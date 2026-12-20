// The finance publish: staged finance changes become entries, once the dedup has decided what is served
// (ADR 0042; plan `know-what-changed`, "Finance (pull request 2)" and "After the review of the first
// finance build"; design note sections 17 to 19).
//
// WHY STAGED. An agent reads the SERVED finance view: a provider's row, or the merged (`union:`) row that
// stands for two providers' copies of one account, charge or position. Only the dedup decides which, and
// it runs after the sync has written the rows. So the triggers of the finance tables stage what changed
// (src/changes/capture.ts) and this step, the last one of `reconcileFinance`, in its transaction and
// under its per-user lock, turns the stage into entries about the served view.
//
// WHICH STAGED ROWS. Ingest batches commit on their own, also while a reconcile runs. A batch the
// reconcile's passes did not read must wait for the next reconcile, or its copy of a charge would be
// published as new before the join. A record is ELIGIBLE when one of its staged rows had finished at the
// reconcile's FIRST snapshot (taken right after its lock), which every pass then saw; or was written by
// the reconcile itself; or belongs to a member of a merged row the reconcile wrote. One publish takes the
// oldest eligible records, at most `publishBatchRecords`, and then the records joined to them: the merged
// rows they name, the eligible members of those, and the records linked by `changes.replaces` (eligible
// or not). So a merged row is never judged without its members, nor a pending charge without its posted
// one. What is left is published by the next transaction, after its own dedup pass (`more`). For each
// record it takes all of its visible staged rows, so what is taken is a PREFIX of the record's history,
// in `seq` order as the bigint it is. No statement joins two intermediate results: the stage's planner
// statistics are usually stale, and a join planned on them re-ran subqueries once per row (measured).
//
// THE DECISION. A provider row is served as itself, as the merged row that hides it, or not at all.
// Per served id, before → after:
//   gone, with a successor     → `replaced`, one per successor, row = the successor
//   gone, without one          → `removed`
//   new, with no predecessor   → `appeared`, or `returned` for a provider row that was removed
//   served on both sides       → `changed` when a compared field differs (dates-only fields alone: nothing)
// A `replaced` holds {id: [old, new]} and every compared field whose served value differs between the old
// record, as the agent last knew it, and the new one (dates only with a real one). With nothing but `id`
// it is a change of id only (a join, an unjoin), not news from the bank.
// A provider row is staged only when it is news (rules 4 and 5 at write time), so its own entries need no
// further test. A merged row is staged on every write. Its appearance and removal need a member row in
// the same publish (two first loads build merged rows that say nothing), but a change to what it serves
// is a change whichever member moved: the dedup can switch the served values to the other provider on
// purpose (ADR 0040), and the agent is told.
// `changes.replaces` (Plaid: a posted transaction names its pending one, on the same connection): the
// pair is one record that changes id. The first publish that holds the posted one tells one `replaced`
// from the pending id, whatever order the two arrive in: with the pending one removed in the same
// publish, removed earlier (the agent saw `removed` first), or still served (its later removal then says
// nothing more). A pending one that arrives after the posted one that names it is not told then; its
// removal is the one `replaced` from it.
//
// WHAT IS NOT TOLD: an erase or disconnect (its reconcile is quiet: it drops what is staged, and moves
// the horizon if anything was, see `discardStaged`); a record whose row went without a recorded delete
// (an erase, a disconnect), and a provider row whose merged row went that way; a bridge that gives old
// records new ids (removals and appearances, as the provider reports them).

import type { PoolClient } from "pg";
import { REGISTRY, UNION_SOID_PREFIX } from "../core/schema.js";
import { CHANGE_BOUNDS } from "./bounds.js";
import { compareColumns } from "./capture.js";
import { moveHorizonToNow } from "./horizon.js";

const IDENT = /^[a-z_][a-z0-9_]*$/;

function qi(name: string): string {
  if (!IDENT.test(name)) throw new Error(`finance publish: refusing identifier ${JSON.stringify(name)}`);
  return `"${name}"`;
}
function ql(word: string): string {
  if (!IDENT.test(word)) throw new Error(`finance publish: refusing literal ${JSON.stringify(word)}`);
  return `'${word}'`;
}

interface StagedObject {
  sector: string;
  object: string;
  table: string;
  /** Compared fields that make an entry. */
  real: string[];
  /** Fields that only date something: they travel with a real change, never alone. */
  dates: string[];
  /** The field in which a record names the record it replaced (`changes.replaces`), or null. */
  replaces: string | null;
  /** Fields that name a record within the connection (`changes.sourceRefs`). */
  sourceRefs: string[];
}

/** The serveDeduped objects, from the REGISTRY (the stage holds these and nothing else). */
export function stagedObjects(): StagedObject[] {
  return Object.entries(REGISTRY)
    .filter(([, s]) => s.serveDeduped === true)
    .map(([key, s]) => {
      const cols = compareColumns(key, s);
      // The publish compares values as the stage encodes a scalar column; a jsonb column is staged by
      // top-level key, which it does not fold. No finance object compares one; a new one is a loud stop.
      if (cols.jsonb.length > 0) throw new Error(`finance publish: ${key} compares a jsonb column`);
      const dot = key.indexOf(".");
      return {
        sector: dot === -1 ? key : key.slice(0, dot),
        object: s.object,
        table: s.table,
        real: cols.real,
        dates: cols.dates,
        replaces: s.changes?.replaces ?? null,
        sourceRefs: [...(s.changes?.sourceRefs ?? [])],
      };
    });
}

/** The reconcile's first snapshot: call right after its lock, before any pass reads a row. */
export async function snapshotForPublish(client: PoolClient): Promise<string> {
  const r = await client.query<{ snap: string }>("select pg_current_snapshot()::text as snap");
  return r.rows[0].snap;
}

const isMerged = (soid: string): boolean => soid.startsWith(UNION_SOID_PREFIX);
const UNION_LIKE = `${UNION_SOID_PREFIX}%`;

// ── 1. Which records ─────────────────────────────────────────────────────────────────────────────────

interface Candidate {
  row_id: string;
  object: string;
  connection_id: string;
  source_object_id: string;
  /** Every merged row id its staged rows name (hid it before or after a write). */
  refs: string[] | null;
  eligible: boolean;
}

/** A staged row counts for this publish (the header's WHICH STAGED ROWS). Aliased `s`; $2 snapshot, $3 ownMerged. */
const ELIGIBLE_ROW = `(pg_visible_in_snapshot(s.txid, $2::pg_snapshot)
                      or s.txid = pg_current_xact_id_if_assigned()
                      or s.shadowed_before = any($3::uuid[])
                      or s.shadowed_after = any($3::uuid[]))`;

/** The records with these ids, one aggregate over their staged rows (by the stage's row index). */
async function candidates(
  client: PoolClient,
  userId: string,
  snapshot: string,
  ownMerged: string[],
  ids: string[],
): Promise<Candidate[]> {
  if (ids.length === 0) return [];
  const r = await client.query<Candidate>(
    `select s.row_id, (array_agg(s.object))[1] as object,
            (array_agg(s.connection_id order by s.seq desc))[1] as connection_id,
            (array_agg(s.source_object_id order by s.seq desc))[1] as source_object_id,
            array_remove(array_agg(s.shadowed_before) || array_agg(s.shadowed_after), null) as refs,
            coalesce(bool_or(${ELIGIBLE_ROW}), false) as eligible
       from change_log_stage s
      where s.row_id = any($4::uuid[]) and s.user_id = $1
      group by s.row_id`,
    [userId, snapshot, ownMerged, ids],
  );
  return r.rows;
}

/**
 * The records this publish takes (the header's WHICH STAGED ROWS): at most `max` eligible ones, oldest
 * first, and the records joined to them. `more`: eligible records were left for the next publish.
 */
async function chooseRecords(
  client: PoolClient,
  userId: string,
  snapshot: string,
  max: number,
): Promise<{ records: string[]; more: boolean }> {
  const own = await client.query<{ row_id: string }>(
    `select distinct s.row_id from change_log_stage s
      where s.user_id = $1 and s.txid = pg_current_xact_id_if_assigned() and s.source_object_id like $2`,
    [userId, UNION_LIKE],
  );
  const ownMerged = own.rows.map((r) => r.row_id);
  // The oldest eligible staged rows, at most `max`, walked on the stage's (user, seq) index: the work
  // does not grow with the stage. Their records are the batch.
  const oldest = await client.query<{ row_id: string }>(
    `select s.row_id from change_log_stage s
      where s.user_id = $1 and ${ELIGIBLE_ROW}
      order by s.seq
      limit $4`,
    [userId, snapshot, ownMerged, max],
  );
  const more = oldest.rows.length >= max;
  const picked = [...new Set(oldest.rows.map((r) => r.row_id))];
  const chosen = new Map<string, Candidate>();
  for (const c of await candidates(client, userId, snapshot, ownMerged, picked)) chosen.set(c.row_id, c);
  if (chosen.size === 0) return { records: [], more: false };

  // Whole groups. A few rounds reach every group the dedup builds (a merged row, its members, a pending
  // and posted pair); a longer chain is cut, and its rest is taken by a later publish. Each round looks
  // only from the records the round before added.
  let frontier = [...chosen.values()];
  for (let round = 0; round < 6 && frontier.length > 0; round++) {
    const merged = new Set<string>();
    for (const c of frontier) {
      if (isMerged(c.source_object_id)) merged.add(c.row_id);
      for (const ref of c.refs ?? []) merged.add(ref);
    }
    const want = new Set<string>();
    for (const id of merged) if (!chosen.has(id)) want.add(id);
    if (merged.size > 0) {
      const members = await client.query<{ row_id: string }>(
        `select distinct s.row_id from change_log_stage s
          where s.user_id = $1 and (s.shadowed_before = any($2::uuid[]) or s.shadowed_after = any($2::uuid[]))`,
        [userId, [...merged]],
      );
      for (const m of members.rows) if (!chosen.has(m.row_id)) want.add(m.row_id);
    }
    const linked = new Set<string>();
    for (const o of stagedObjects()) {
      if (!o.replaces) continue;
      const of = frontier.filter((c) => c.object === o.object && !isMerged(c.source_object_id));
      if (of.length === 0) continue;
      const t = qi(o.table);
      const f = qi(o.replaces);
      // One lookup per record on the connection's own index (a connection belongs to one user), so a stale
      // row estimate cannot turn it into a scan of the user's rows per record.
      const r = await client.query<{ row_id: string | null }>(
        `select unnest(array(select q.id from ${t} q
                               where q.connection_id = k.connection_id and q.${f} = k.source_object_id)) as row_id
           from unnest($1::uuid[], $2::text[]) as k(connection_id, source_object_id)
         union
         select (select p.id from ${t} p
                  where p.connection_id = q.connection_id and p.source_object_id = q.${f})
           from ${t} q
          where q.id = any($3::uuid[]) and q.${f} is not null`,
        [of.map((c) => c.connection_id), of.map((c) => c.source_object_id), of.map((c) => c.row_id)],
      );
      for (const x of r.rows) if (x.row_id !== null && !chosen.has(x.row_id)) linked.add(x.row_id);
    }
    if (want.size === 0 && linked.size === 0) break;
    const got = await candidates(client, userId, snapshot, ownMerged, [...want, ...linked]);
    frontier = [];
    for (const g of got) {
      if (!linked.has(g.row_id) && !g.eligible) continue;
      chosen.set(g.row_id, g);
      frontier.push(g);
    }
  }
  return { records: [...chosen.keys()], more };
}

// ── 2. What the taken rows say ───────────────────────────────────────────────────────────────────────

interface Taken {
  object: string;
  row_id: string;
  first_op: "insert" | "update" | "delete";
  last_op: "insert" | "update" | "delete";
  served_before: boolean | null;
  shadowed_before: string | null;
  refs: Array<string | null> | null;
  last_connection_id: string;
  last_source_object_id: string;
  /** Real (and, with one, dates-only) fields that differ between the first before and the last after. */
  changed_fields: string | null;
  /** Each staged field's value before the first staged write: what the agent last knew. */
  fold_b: Record<string, unknown> | null;
}

let cachedTakeSql: string | null = null;

/**
 * Delete the chosen records' staged rows and fold each record's history. No join: window functions and
 * two group-bys over the deleted rows.
 */
function takeSql(): string {
  if (cachedTakeSql) return cachedTakeSql;
  cachedTakeSql = `
    with taken as (
      delete from change_log_stage s
       where s.row_id = any($2::uuid[]) and s.user_id = $1
      returning s.seq, s.object, s.row_id, s.connection_id, s.source_object_id, s.op, s.served_before,
                s.shadowed_before, s.shadowed_after, s.fields
    ),
    ordered as (
      select t.seq, t.object, t.row_id, t.fields,
             first_value(t.op) over w as first_op,
             last_value(t.op) over w as last_op,
             first_value(t.served_before) over w as served_before,
             first_value(t.shadowed_before) over w as shadowed_before,
             array_agg(t.shadowed_before) over w || array_agg(t.shadowed_after) over w as refs,
             last_value(t.connection_id) over w as last_connection_id,
             last_value(t.source_object_id) over w as last_source_object_id
        from taken t
      window w as (partition by t.row_id order by t.seq rows between unbounded preceding and unbounded following)
    ),
    per_key as (
      select o.row_id, e.key,
             (array_agg(o.object))[1] as object,
             (array_agg(o.first_op))[1] as first_op,
             (array_agg(o.last_op))[1] as last_op,
             (array_agg(o.served_before))[1] as served_before,
             (array_agg(o.shadowed_before))[1] as shadowed_before,
             min(o.refs) as refs,
             (array_agg(o.last_connection_id))[1] as last_connection_id,
             (array_agg(o.last_source_object_id))[1] as last_source_object_id,
             (array_agg(e.value -> 0 order by o.seq))[1] as b,
             (array_agg(e.value -> 1 order by o.seq desc))[1] as a
        from ordered o
        left join lateral jsonb_each(o.fields) e on true
       group by o.row_id, e.key
    ),
    rec as (
      select k.row_id,
             (array_agg(k.object))[1] as object,
             (array_agg(k.first_op))[1] as first_op,
             (array_agg(k.last_op))[1] as last_op,
             (array_agg(k.served_before))[1] as served_before,
             (array_agg(k.shadowed_before))[1] as shadowed_before,
             min(k.refs) as refs,
             (array_agg(k.last_connection_id))[1] as last_connection_id,
             (array_agg(k.last_source_object_id))[1] as last_source_object_id,
             jsonb_object_agg(k.key, jsonb_build_array(k.b, k.a))
               filter (where k.key is not null and k.b is distinct from k.a and ($3::jsonb #>> array[k.object, k.key]) = 'real')
               as real_d,
             jsonb_object_agg(k.key, jsonb_build_array(k.b, k.a))
               filter (where k.key is not null and k.b is distinct from k.a and ($3::jsonb #>> array[k.object, k.key]) = 'dates')
               as dates_d,
             jsonb_object_agg(k.key, k.b) filter (where k.key is not null) as fold_b
        from per_key k
       group by k.row_id
    )
    select rec.object, rec.row_id, rec.first_op, rec.last_op, rec.served_before, rec.shadowed_before, rec.refs,
           rec.last_connection_id, rec.last_source_object_id, rec.fold_b,
           case when rec.real_d is not null then (rec.real_d || coalesce(rec.dates_d, '{}'::jsonb))::text end
             as changed_fields
      from rec
     order by rec.object, rec.row_id`;
  return cachedTakeSql;
}

/** {object: {field: "real" | "dates"}}: which staged keys make a change, and which only date one. */
function rulesJson(): string {
  const out: Record<string, Record<string, "real" | "dates">> = {};
  for (const o of stagedObjects()) {
    const m: Record<string, "real" | "dates"> = {};
    for (const k of o.real) m[k] = "real";
    for (const k of o.dates) m[k] = "dates";
    out[o.object] = m;
  }
  return JSON.stringify(out);
}

// ── 3. The rows as they are now ──────────────────────────────────────────────────────────────────────

interface Now {
  object: string;
  id: string;
  connection_id: string;
  source_object_id: string;
  live: boolean;
  ptr: string | null;
  /** The `changes.replaces` value: the record this one names as the one it replaced. */
  link: string | null;
  /** Compared fields, in the stage's encoding. */
  vals: Record<string, unknown>;
}

let cachedNowSql: string | null = null;

/** Every finance row with one of these ids, by primary key, across the staged tables. */
function nowSql(): string {
  if (cachedNowSql) return cachedNowSql;
  cachedNowSql = stagedObjects()
    .map((o) => {
      const pairs = [...o.real, ...o.dates].map((k) => `${ql(k)}, postern_change_value(to_jsonb(x.${qi(k)}))`);
      if (pairs.length > 50) throw new Error(`finance publish: ${o.object} compares more than 50 fields`);
      return `select ${ql(o.object)} as object, x.id, x.connection_id, x.source_object_id,
                     x.deleted_at is null as live, x.shadowed_by_id as ptr,
                     ${o.replaces ? `x.${qi(o.replaces)}` : "null::text"} as link,
                     jsonb_build_object(${pairs.join(", ")}) as vals
                from ${qi(o.table)} x
               where x.id = any($1::uuid[])`;
    })
    .join("\n      union all\n");
  return cachedNowSql;
}

async function readNow(client: PoolClient, ids: Iterable<string>, into: Map<string, Now>): Promise<void> {
  const want = [...new Set(ids)].filter((id) => !into.has(id));
  if (want.length === 0) return;
  const r = await client.query<Now>(nowSql(), [want]);
  for (const row of r.rows) into.set(row.id, row);
}

/** For each record of an object with `changes.replaces`: the live row on its connection that names it. */
async function successors(client: PoolClient, recs: Taken[], now: Map<string, Now>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const o of stagedObjects()) {
    if (!o.replaces) continue;
    const of = recs.filter((r) => r.object === o.object && !isMerged(r.last_source_object_id));
    if (of.length === 0) continue;
    const ident = of.map((r) => now.get(r.row_id) ?? { connection_id: r.last_connection_id, source_object_id: r.last_source_object_id });
    const r = await client.query<{ named: string; id: string }>(
      `select k.row_id as named, q.id
         from unnest($1::uuid[], $2::uuid[], $3::text[]) as k(row_id, connection_id, source_object_id)
         cross join lateral (
           select q.id from ${qi(o.table)} q
            where q.connection_id = k.connection_id and q.${qi(o.replaces)} = k.source_object_id
              and q.deleted_at is null
            order by q.id
            limit 1) q`,
      [of.map((r) => r.row_id), ident.map((x) => x.connection_id), ident.map((x) => x.source_object_id)],
    );
    for (const x of r.rows) out.set(x.named, x.id);
  }
  return out;
}

/** For each record that names another (`changes.replaces`): that row, on the same connection. */
async function predecessors(client: PoolClient, recs: Taken[], now: Map<string, Now>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const o of stagedObjects()) {
    if (!o.replaces) continue;
    const of = recs
      .map((r) => now.get(r.row_id))
      .filter((x): x is Now => x !== undefined && x.object === o.object && x.link !== null && !isMerged(x.source_object_id));
    if (of.length === 0) continue;
    const r = await client.query<{ namer: string; id: string }>(
      `select k.row_id as namer, p.id
         from unnest($1::uuid[], $2::uuid[], $3::text[]) as k(row_id, connection_id, link)
         cross join lateral (
           select p.id from ${qi(o.table)} p
            where p.connection_id = k.connection_id and p.source_object_id = k.link
            limit 1) p`,
      [of.map((x) => x.id), of.map((x) => x.connection_id), of.map((x) => x.link)],
    );
    for (const x of r.rows) if (x.id !== x.namer) out.set(x.namer, x.id);
  }
  return out;
}

/** The connections whose rows a merged row is built from now (its members). */
async function currentMembers(client: PoolClient, merged: string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (merged.length === 0) return out;
  const sql = stagedObjects()
    .map((o) => `select x.shadowed_by_id as m, x.connection_id from ${qi(o.table)} x where x.shadowed_by_id = any($1::uuid[])`)
    .join(" union ");
  const r = await client.query<{ m: string; connection_id: string }>(sql, [merged]);
  for (const x of r.rows) {
    const set = out.get(x.m) ?? new Set<string>();
    set.add(x.connection_id);
    out.set(x.m, set);
  }
  return out;
}

// ── 4. The decision ──────────────────────────────────────────────────────────────────────────────────

export type PublishedKind = "appeared" | "changed" | "removed" | "returned" | "replaced";

export interface PublishResult {
  /** Records taken (each counted once). */
  records: number;
  /** Entries written, by kind. */
  entries: Record<PublishedKind, number>;
  /** Eligible records were left for the next publish (the batch bound). */
  more: boolean;
}

interface Entry {
  kind: PublishedKind;
  object: string;
  rowId: string;
  connectionId: string;
  sourceObjectId: string;
  fields: string | null;
  /** Merged row ids the entry names: their members' data may be in it. */
  names: string[];
}

/** JSON values from Postgres, compared as Postgres would print them (object keys in order). */
function same(a: unknown, b: unknown): boolean {
  return stable(a) === stable(b);
}
function stable(v: unknown): string {
  if (v === undefined) return "undefined";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
    .join(",")}}`;
}

/**
 * Publish what the stage holds for `userId`, as the dedup has decided it. Call it last, inside the
 * reconcile's transaction, with the snapshot `snapshotForPublish` took right after the lock. Takes at
 * most `maxRecords` eligible records and the records joined to them (default `publishBatchRecords`).
 */
export async function publishStaged(
  client: PoolClient,
  userId: string,
  snapshot: string,
  opts?: { maxRecords?: number },
): Promise<PublishResult> {
  const counts: Record<PublishedKind, number> = { appeared: 0, changed: 0, removed: 0, returned: 0, replaced: 0 };
  const chosen = await chooseRecords(client, userId, snapshot, opts?.maxRecords ?? CHANGE_BOUNDS.publishBatchRecords);
  if (chosen.records.length === 0) return { records: 0, entries: counts, more: false };
  const taken = (await client.query<Taken>(takeSql(), [userId, chosen.records, rulesJson()])).rows;
  const objects = new Map(stagedObjects().map((o) => [o.object, o]));
  const objectOf = (name: string): StagedObject => {
    const o = objects.get(name);
    if (!o) throw new Error(`finance publish: staged object ${JSON.stringify(name)} is not in the REGISTRY`);
    return o;
  };
  const recs = new Map(taken.map((r) => [r.row_id, r]));
  const refsOf = (r: Taken): string[] => (r.refs ?? []).filter((x): x is string => x !== null);

  // The rows as they are now: the records, the merged rows they name, and what those point to.
  const now = new Map<string, Now>();
  await readNow(client, [...recs.keys(), ...taken.flatMap(refsOf)], now);
  const succ = await successors(client, taken, now);
  const pred = await predecessors(client, taken, now);
  await readNow(client, [...succ.values(), ...pred.values()], now);
  await readNow(client, [...now.values()].map((x) => x.ptr).filter((x): x is string => x !== null), now);

  const servedNow = (id: string): boolean => {
    const x = now.get(id);
    return x !== undefined && x.live && x.ptr === null;
  };
  /** The id a row is served under now: itself, the merged row that hides it, or nothing. */
  const servedIdNow = (id: string): string | null => {
    const x = now.get(id);
    if (!x || !x.live) return null;
    if (x.ptr === null) return id;
    return servedNow(x.ptr) ? x.ptr : null;
  };
  const merged = (r: Taken): boolean => isMerged(r.last_source_object_id);

  // Before and after, per record. A record whose row went without a recorded delete (an erase, a
  // disconnect: their deletes record nothing) is not told, nor is a provider row whose merged row went so.
  const skip = new Set<string>();
  const before = new Map<string, string | null>();
  const after = new Map<string, string | null>();
  for (const r of taken) {
    if (!now.has(r.row_id) && r.last_op !== "delete") {
      skip.add(r.row_id);
      continue;
    }
    const b = r.first_op === "insert" ? null : r.served_before ? r.row_id : merged(r) ? null : r.shadowed_before;
    if (b !== null && b !== r.row_id) {
      const m = recs.get(b);
      if (!now.has(b) && !(m && m.last_op === "delete")) {
        skip.add(r.row_id);
        continue;
      }
    }
    before.set(r.row_id, b);
    after.set(r.row_id, merged(r) ? (servedNow(r.row_id) ? r.row_id : null) : servedIdNow(r.row_id));
  }
  const live = taken.filter((r) => !skip.has(r.row_id));
  const servedAfter = (id: string): boolean => (recs.has(id) ? after.get(id) === id : servedNow(id));

  // Merged rows that one of their members' staged rows touches.
  const explained = new Set<string>();
  for (const r of live) {
    if (merged(r)) continue;
    for (const ref of refsOf(r)) explained.add(ref);
    const p = now.get(r.row_id)?.ptr;
    if (p) explained.add(p);
  }

  // Edges old → new served id. An id edge only when the old id is no longer served (a merged row that
  // continues keeps its id); a link edge (`changes.replaces`) whenever the posted one is first told.
  const edges = new Map<string, { from: string; to: string }>();
  const edge = (from: string, to: string): void => {
    if (from !== to) edges.set(`${from}>${to}`, { from, to });
  };
  const continued = new Set<string>(); // gone, and an earlier entry already said what continues it
  const suppressed = new Set<string>(); // a pending one that a posted one already continues
  const laterLinks: Array<{ from: string; pending: string; to: string; sector: string }> = [];
  for (const r of live) {
    if (merged(r)) continue;
    const b = before.get(r.row_id) ?? null;
    const a = after.get(r.row_id) ?? null;
    if (b !== null && a !== null && b !== a && !servedAfter(b)) edge(b, a);
    if (!objectOf(r.object).replaces) continue;
    const q = succ.get(r.row_id);
    const qServed = q ? servedIdNow(q) : null;
    if (b !== null && a === null && q && qServed) {
      const qr = recs.get(q);
      if (qr && qr.first_op === "insert" && !skip.has(q)) edge(b, qServed);
      else laterLinks.push({ from: b, pending: r.row_id, to: qServed, sector: objectOf(r.object).sector });
    }
    if (b === null && a !== null) {
      const p = pred.get(r.row_id);
      if (p) {
        const pr = recs.get(p);
        if (!(pr && pr.first_op === "insert")) {
          const from = pr && !skip.has(p) ? (before.get(p) ?? p) : (servedIdNow(p) ?? p);
          edge(from, a);
        }
      }
      if (q && qServed) suppressed.add(r.row_id);
    }
  }
  // A pending one removed now, whose posted one was told before: linked then, unless no entry says so
  // (both arrived in a first load, say). The record of changes is the memory here.
  if (laterLinks.length > 0) {
    const told = await client.query<{ old: string }>(
      `select distinct (l.fields -> 'id' ->> 0) as old from change_log l
        where l.user_id = $1 and l.kind = 'replaced' and (l.fields -> 'id' ->> 0) = any($3::text[])
          and l.sector = any($2::text[])`,
      [userId, [...new Set(laterLinks.map((x) => x.sector))], laterLinks.map((x) => x.pending)],
    );
    const linked = new Set(told.rows.map((x) => x.old));
    for (const x of laterLinks) {
      if (linked.has(x.pending)) continued.add(x.pending);
      else edge(x.from, x.to);
    }
  }

  // Values, to say what differs across a `replaced`.
  await readNow(client, [...edges.values()].flatMap((e) => [e.from, e.to]), now);
  const beforeVals = (id: string): Record<string, unknown> => {
    const r = recs.get(id);
    return { ...(now.get(id)?.vals ?? {}), ...(r?.fold_b ?? {}) };
  };
  const identOf = (id: string): { object: string; connectionId: string; sourceObjectId: string } | null => {
    const x = now.get(id);
    if (x) return { object: x.object, connectionId: x.connection_id, sourceObjectId: x.source_object_id };
    const r = recs.get(id);
    return r ? { object: r.object, connectionId: r.last_connection_id, sourceObjectId: r.last_source_object_id } : null;
  };

  const entries: Entry[] = [];
  const covered = new Set<string>();
  const outgoing = new Set<string>();
  for (const e of edges.values()) {
    const to = identOf(e.to);
    if (!to) continue;
    const o = objectOf(to.object);
    const b = beforeVals(e.from);
    const a = now.get(e.to)?.vals ?? {};
    const differs = (k: string): boolean => k in b && k in a && !same(b[k], a[k]);
    const fields: Record<string, unknown> = { id: [e.from, e.to] };
    const acrossConnections = identOf(e.from)?.connectionId !== to.connectionId;
    const real = o.real.filter(
      (k) => k !== o.replaces && !(acrossConnections && o.sourceRefs.includes(k)) && differs(k),
    );
    for (const k of real) fields[k] = [b[k], a[k]];
    if (real.length > 0) for (const k of o.dates.filter(differs)) fields[k] = [b[k], a[k]];
    entries.push({
      kind: "replaced",
      object: to.object,
      rowId: e.to,
      connectionId: to.connectionId,
      sourceObjectId: to.sourceObjectId,
      fields: JSON.stringify(fields),
      names: [e.from, e.to],
    });
    covered.add(e.to);
    outgoing.add(e.from);
  }
  const own = (r: Taken, kind: PublishedKind, fields: string | null): Entry => {
    const x = now.get(r.row_id);
    return {
      kind,
      object: r.object,
      rowId: r.row_id,
      connectionId: x?.connection_id ?? r.last_connection_id,
      sourceObjectId: x?.source_object_id ?? r.last_source_object_id,
      fields,
      names: [r.row_id],
    };
  };
  for (const r of live) {
    const servedBefore = before.get(r.row_id) === r.row_id;
    const isAfter = after.get(r.row_id) === r.row_id;
    if (servedBefore && !isAfter) {
      // Gone: told by its `replaced` entries, or removed.
      if (outgoing.has(r.row_id) || continued.has(r.row_id)) continue;
      if (merged(r) && !explained.has(r.row_id)) continue;
      entries.push(own(r, "removed", null));
    } else if (!servedBefore && isAfter) {
      // New: unless it continues something gone.
      if (covered.has(r.row_id) || suppressed.has(r.row_id)) continue;
      if (merged(r)) {
        if (explained.has(r.row_id)) entries.push(own(r, "appeared", null));
        continue;
      }
      const wasRemoved = r.first_op !== "insert" && r.served_before === false && r.shadowed_before === null;
      entries.push(wasRemoved ? own(r, "returned", r.changed_fields) : own(r, "appeared", null));
    } else if (servedBefore && isAfter && r.changed_fields !== null) {
      // Served on both sides: a change to what is served is a change, whichever member moved.
      entries.push(own(r, "changed", r.changed_fields));
    }
  }

  if (entries.length > 0) {
    // An entry that names a merged row may hold the data of every connection in it.
    const named = [...new Set(entries.flatMap((e) => e.names).filter((id) => isMerged(identOf(id)?.sourceObjectId ?? "")))];
    const members = await currentMembers(client, named);
    for (const r of taken) {
      for (const ref of refsOf(r)) {
        const set = members.get(ref) ?? new Set<string>();
        set.add(r.last_connection_id);
        members.set(ref, set);
      }
    }
    const membersOf = (e: Entry): string | null => {
      const set = new Set<string>();
      for (const id of e.names) {
        if (!isMerged(identOf(id)?.sourceObjectId ?? "")) continue;
        for (const c of members.get(id) ?? []) set.add(c);
        const x = identOf(id);
        if (x) set.add(x.connectionId);
      }
      if (set.size === 0) return null;
      set.add(e.connectionId);
      return JSON.stringify([...set].sort());
    };
    const ins = await client.query<{ kind: PublishedKind }>(
      `insert into change_log (user_id, connection_id, sector, object, row_id, source_object_id, kind, fields, members)
       select $1, e.connection_id, e.sector, e.object, e.row_id, e.source_object_id, e.kind, e.fields::jsonb,
              (select array_agg(m::uuid) from jsonb_array_elements_text(e.members::jsonb) m)
         from unnest($2::uuid[], $3::text[], $4::text[], $5::uuid[], $6::text[], $7::text[], $8::text[], $9::text[])
              with ordinality as e(connection_id, sector, object, row_id, source_object_id, kind, fields, members, n)
        where exists (select 1 from connectors c where c.id = e.connection_id)
        order by e.n
       returning kind`,
      [
        userId,
        entries.map((e) => e.connectionId),
        entries.map((e) => objectOf(e.object).sector),
        entries.map((e) => e.object),
        entries.map((e) => e.rowId),
        entries.map((e) => e.sourceObjectId),
        entries.map((e) => e.kind),
        entries.map((e) => e.fields),
        entries.map(membersOf),
      ],
    );
    for (const r of ins.rows) counts[r.kind]++;
  }
  return { records: taken.length, entries: counts, more: chosen.more };
}

/**
 * The quiet reconcile's step (erase, disconnect): what is staged for the user is dropped, not published,
 * because the data it was about may be gone and the entries about merged rows were forgotten. When
 * anything was dropped, a change the agent was owed may be lost, so the user's finance horizon moves to
 * the present and every earlier position is told "too old". Normally nothing is staged at that moment:
 * every reconcile publishes what it staged. The caller's transaction took `lockHorizons` before its
 * first write (src/changes/horizon.ts).
 */
export async function discardStaged(client: PoolClient, userId: string): Promise<number> {
  const r = await client.query<{ object: string }>(
    `delete from change_log_stage where user_id = $1 returning object`,
    [userId],
  );
  if (r.rows.length === 0) return 0;
  const sectors = [...new Set(r.rows.map((x) => stagedObjects().find((o) => o.object === x.object)?.sector))];
  if (sectors.some((x) => x === undefined)) throw new Error("finance publish: a staged object is not in the REGISTRY");
  await moveHorizonToNow(client, sectors.map(() => userId), sectors as string[]);
  return r.rows.length;
}
