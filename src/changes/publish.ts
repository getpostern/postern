// The finance publish: staged finance changes become entries, once the dedup has decided what is served
// (ADR 0042; plan `know-what-changed`, "Finance (pull request 2)"; design note section 13).
//
// WHY STAGED. An agent reads the SERVED finance view: a provider's row, or the merged (`union:`) row that
// stands for two providers' copies of one account, charge or position. Only the dedup decides which, and
// it runs after the sync has written the rows. So the triggers of the finance tables stage what changed
// (src/changes/capture.ts) and this step, the last one of `reconcileFinance`, in its transaction and
// under its per-user lock, turns the stage into entries about the served view.
//
// WHICH STAGED ROWS. Ingest batches commit on their own, also while a reconcile runs. A batch the
// reconcile's passes did not read must wait for the next reconcile, or its copy of a charge would be
// published as new before the join. The publish takes the staged rows of these records:
//   * every record with a row whose transaction had finished at the reconcile's FIRST snapshot (taken
//     right after its lock), which every pass then saw;
//   * every record the reconcile itself wrote, every member of a merged row it wrote, and every record
//     linked to one of those by the object's `changes.replaces` field.
// For each record it takes all of its visible staged rows, in one delete, so what is taken is a PREFIX of
// the record's history; its order is `seq`, compared in SQL as the bigint it is. The state after is read
// in that same statement, so it is the state those rows end in. A failed reconcile rolls back, and the
// stage keeps everything for the next one.
//
// THE DECISION. A provider row is served as itself, as the merged row that hides it, or not at all.
// Per served id, before → after:
//   gone, with a successor     → `replaced`, one per successor, row = the successor, fields {id:[old,new]}
//                                and nothing else (a merged row's source id is built from its members' ids)
//   gone, without one          → `removed`
//   new, with no predecessor   → `appeared`, or `returned` for a provider row that was removed
//   served on both sides       → `changed` when a compared field differs (dates-only fields alone: nothing)
// A provider row is staged only when it is news (rules 4 and 5 at write time), so its own entries need no
// further test. A merged row is staged on every write; its entry needs a member row in the same publish,
// so a merged row built from two first loads, or recomputed by a new Postern build, says nothing.
// `changes.replaces` (Plaid: a posted transaction names its pending one): a removed record whose live
// successor on the same connection names it is `replaced` by that successor's served id.
//
// WHAT IS NOT TOLD (design note section 13): an erase or disconnect (the reconcile it runs is quiet and
// publishes nothing); a merged holding whose served values switch provider because only a date moved; a
// bridge that gives old records new ids (removals and appearances, as the provider reports them).

import type { PoolClient } from "pg";
import { REGISTRY, UNION_SOID_PREFIX } from "../core/schema.js";
import { compareColumns } from "./capture.js";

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
}

/** The serveDeduped objects, from the REGISTRY (the stage holds these and nothing else). */
export function stagedObjects(): StagedObject[] {
  return Object.entries(REGISTRY)
    .filter(([, s]) => s.serveDeduped === true)
    .map(([key, s]) => {
      const cols = compareColumns(key, s);
      const dot = key.indexOf(".");
      return {
        sector: dot === -1 ? key : key.slice(0, dot),
        object: s.object,
        table: s.table,
        real: [...cols.real, ...cols.jsonb],
        dates: cols.dates,
        replaces: s.changes?.replaces ?? null,
      };
    });
}

/** The reconcile's first snapshot: call right after its lock, before any pass reads a row. */
export async function snapshotForPublish(client: PoolClient): Promise<string> {
  const r = await client.query<{ snap: string }>("select pg_current_snapshot()::text as snap");
  return r.rows[0].snap;
}

interface Row {
  object: string;
  row_id: string;
  first_op: "insert" | "update" | "delete";
  served_before: boolean | null;
  shadowed_before: string | null;
  connection_id: string;
  source_object_id: string;
  present: boolean;
  live: boolean;
  ptr: string | null;
  ptr_served: boolean;
  ptr_connection_id: string | null;
  ptr_source_object_id: string | null;
  changed_fields: string | null;
  succ_id: string | null;
  succ_served: boolean | null;
  succ_connection_id: string | null;
  succ_source_object_id: string | null;
  succ_ptr: string | null;
  succ_ptr_served: boolean | null;
  succ_ptr_connection_id: string | null;
  succ_ptr_source_object_id: string | null;
}

const isMerged = (soid: string): boolean => soid.startsWith(UNION_SOID_PREFIX);

interface StageMeta {
  row_id: string;
  object: string;
  connection_id: string;
  source_object_id: string;
  shadowed_before: string | null;
  shadowed_after: string | null;
  visible: boolean;
  own: boolean | null;
}

/**
 * Which records this publish takes (the header's WHICH STAGED ROWS). Set logic over the user's staged
 * rows, read once and linearly: ids and flags only, never a field value. Done here, not in one SQL
 * statement, because the stage fills and empties all day, so its planner statistics are usually stale,
 * and a join planned on them re-ran whole subqueries once per row (1.4 s for 1,100 rows, measured).
 */
async function chooseRecords(client: PoolClient, userId: string, snapshot: string): Promise<string[]> {
  const meta = await client.query<StageMeta>(
    `select s.row_id, s.object, s.connection_id, s.source_object_id, s.shadowed_before, s.shadowed_after,
            pg_visible_in_snapshot(s.txid, $2::pg_snapshot) as visible,
            s.txid = pg_current_xact_id_if_assigned() as own
       from change_log_stage s
      where s.user_id = $1`,
    [userId, snapshot],
  );
  const mergedWritten = new Set<string>();
  for (const r of meta.rows) if (r.own && isMerged(r.source_object_id)) mergedWritten.add(r.row_id);
  const seed = new Set<string>();
  for (const r of meta.rows) {
    const member =
      (r.shadowed_before !== null && mergedWritten.has(r.shadowed_before)) ||
      (r.shadowed_after !== null && mergedWritten.has(r.shadowed_after));
    if (r.visible || r.own || member) seed.add(r.row_id);
  }
  // `changes.replaces`: the live record that names a seeded one, and the record a seeded one names.
  for (const o of stagedObjects()) {
    if (!o.replaces) continue;
    const seeded = new Map<string, StageMeta>();
    for (const r of meta.rows) if (r.object === o.object && seed.has(r.row_id)) seeded.set(r.row_id, r);
    if (seeded.size === 0) continue;
    const rows = [...seeded.values()];
    const t = qi(o.table);
    const f = qi(o.replaces);
    // Each lookup is a subquery per seeded record, on the connection's own index (a connection belongs to
    // one user), so a stale row estimate cannot turn it into a scan of all the user's rows per record (on
    // a user's first sync, before any analyze, a join here filtered 810,000 rows for 900: 178 ms, measured).
    const linked = await client.query<{ row_id: string | null }>(
      `select unnest(array(select q.id from ${t} q
                             where q.connection_id = k.connection_id and q.${f} = k.source_object_id)) as row_id
         from unnest($1::uuid[], $2::text[]) as k(connection_id, source_object_id)
       union
       select (select p.id from ${t} p
                where p.connection_id = q.connection_id and p.source_object_id = q.${f})
         from ${t} q
        where q.id = any($3::uuid[]) and q.${f} is not null`,
      [rows.map((r) => r.connection_id), rows.map((r) => r.source_object_id), rows.map((r) => r.row_id)],
    );
    for (const r of linked.rows) if (r.row_id !== null) seed.add(r.row_id);
  }
  return [...seed];
}

let cachedSql: string | null = null;

/**
 * The statement that takes the chosen records' staged rows and reads the state they end in. Built from
 * the REGISTRY. No step joins two intermediate results, so a stale row estimate cannot make it
 * quadratic: the delete is by a constant id array (hashed), each record's history folds by window
 * functions and two group-bys, and its current row and successor are index lookups per record.
 */
function takeSql(): string {
  if (cachedSql) return cachedSql;
  const objs = stagedObjects();
  const cur = objs.map((o) => {
    const t = qi(o.table);
    return `select true as present, x.connection_id, x.source_object_id, x.deleted_at is null as live,
                   x.shadowed_by_id as ptr,
                   (u.id is not null and u.deleted_at is null and u.shadowed_by_id is null) as ptr_served,
                   u.connection_id as ptr_connection_id, u.source_object_id as ptr_source_object_id
              from ${t} x
              left join ${t} u on u.id = x.shadowed_by_id
             where rec.object = ${ql(o.object)} and x.id = rec.row_id`;
  });
  const succ = objs
    .filter((o) => o.replaces)
    .map((o) => {
      const t = qi(o.table);
      const f = qi(o.replaces as string);
      return `(select q.id as succ_id, q.shadowed_by_id is null as succ_served,
                      q.connection_id as succ_connection_id, q.source_object_id as succ_source_object_id,
                      q.shadowed_by_id as succ_ptr,
                      (u.id is not null and u.deleted_at is null and u.shadowed_by_id is null) as succ_ptr_served,
                      u.connection_id as succ_ptr_connection_id, u.source_object_id as succ_ptr_source_object_id
                 from ${t} q
                 left join ${t} u on u.id = q.shadowed_by_id
                where rec.object = ${ql(o.object)} and q.connection_id = rec.last_connection_id
                  and q.${f} = rec.last_source_object_id and q.deleted_at is null
                order by q.id
                limit 1)`;
    });
  const noSucc =
    "select null::uuid as succ_id, null::boolean as succ_served, null::uuid as succ_connection_id, " +
    "null::text as succ_source_object_id, null::uuid as succ_ptr, null::boolean as succ_ptr_served, " +
    "null::uuid as succ_ptr_connection_id, null::text as succ_ptr_source_object_id where false";
  cachedSql = `
    with taken as (
      delete from change_log_stage s
       where s.user_id = $1 and s.row_id = any($2::uuid[])
      returning s.seq, s.object, s.row_id, s.connection_id, s.source_object_id, s.op, s.served_before,
                s.shadowed_before, s.fields
    ),
    ordered as (
      select t.seq, t.object, t.row_id, t.fields,
             first_value(t.op) over w as first_op,
             first_value(t.served_before) over w as served_before,
             first_value(t.shadowed_before) over w as shadowed_before,
             last_value(t.connection_id) over w as last_connection_id,
             last_value(t.source_object_id) over w as last_source_object_id
        from taken t
      window w as (partition by t.row_id order by t.seq rows between unbounded preceding and unbounded following)
    ),
    per_key as (
      select o.row_id, e.key,
             (array_agg(o.object))[1] as object,
             (array_agg(o.first_op))[1] as first_op,
             (array_agg(o.served_before))[1] as served_before,
             (array_agg(o.shadowed_before))[1] as shadowed_before,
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
             (array_agg(k.served_before))[1] as served_before,
             (array_agg(k.shadowed_before))[1] as shadowed_before,
             (array_agg(k.last_connection_id))[1] as last_connection_id,
             (array_agg(k.last_source_object_id))[1] as last_source_object_id,
             jsonb_object_agg(k.key, jsonb_build_array(k.b, k.a))
               filter (where k.key is not null and k.b is distinct from k.a and ($3::jsonb #>> array[k.object, k.key]) = 'real')
               as real_d,
             jsonb_object_agg(k.key, jsonb_build_array(k.b, k.a))
               filter (where k.key is not null and k.b is distinct from k.a and ($3::jsonb #>> array[k.object, k.key]) = 'dates')
               as dates_d
        from per_key k
       group by k.row_id
    )
    select rec.object, rec.row_id, rec.first_op, rec.served_before, rec.shadowed_before,
           coalesce(cur.connection_id, rec.last_connection_id) as connection_id,
           coalesce(cur.source_object_id, rec.last_source_object_id) as source_object_id,
           coalesce(cur.present, false) as present, coalesce(cur.live, false) as live,
           cur.ptr, coalesce(cur.ptr_served, false) as ptr_served, cur.ptr_connection_id, cur.ptr_source_object_id,
           case when rec.real_d is not null then (rec.real_d || coalesce(rec.dates_d, '{}'::jsonb))::text end
             as changed_fields,
           succ.succ_id, succ.succ_served, succ.succ_connection_id, succ.succ_source_object_id,
           succ.succ_ptr, succ.succ_ptr_served, succ.succ_ptr_connection_id, succ.succ_ptr_source_object_id
      from rec
      left join lateral (${cur.join("\n      union all\n")}) cur on true
      left join lateral (${succ.length > 0 ? succ.join("\n      union all\n") : noSucc}) succ on true
     order by rec.object, rec.row_id`;
  return cachedSql;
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

export type PublishedKind = "appeared" | "changed" | "removed" | "returned" | "replaced";

export interface PublishResult {
  /** Staged rows consumed (each record counted once). */
  records: number;
  /** Entries written, by kind. */
  entries: Record<PublishedKind, number>;
}

interface Ident {
  object: string;
  connectionId: string;
  sourceObjectId: string;
}

interface Entry {
  kind: PublishedKind;
  object: string;
  rowId: string;
  connectionId: string;
  sourceObjectId: string;
  fields: string | null;
}

/**
 * Publish what the stage holds for `userId`, as the dedup has decided it. Call it last, inside the
 * reconcile's transaction, with the snapshot `snapshotForPublish` took right after the lock.
 */
export async function publishStaged(client: PoolClient, userId: string, snapshot: string): Promise<PublishResult> {
  const counts: Record<PublishedKind, number> = { appeared: 0, changed: 0, removed: 0, returned: 0, replaced: 0 };
  const records = await chooseRecords(client, userId, snapshot);
  if (records.length === 0) return { records: 0, entries: counts };
  const res = await client.query<Row>(takeSql(), [userId, records, rulesJson()]);
  const rows = res.rows;
  const sectors = new Map(stagedObjects().map((o) => [o.object, o.sector]));
  const sectorOf = (object: string): string => {
    const sector = sectors.get(object);
    if (!sector) throw new Error(`finance publish: staged object ${JSON.stringify(object)} is not in the REGISTRY`);
    return sector;
  };
  // Every id an entry may name, with where it lives.
  const ident = new Map<string, Ident>();
  for (const r of rows) {
    ident.set(r.row_id, { object: r.object, connectionId: r.connection_id, sourceObjectId: r.source_object_id });
    if (r.ptr && r.ptr_connection_id && r.ptr_source_object_id) {
      ident.set(r.ptr, { object: r.object, connectionId: r.ptr_connection_id, sourceObjectId: r.ptr_source_object_id });
    }
    if (r.succ_id && r.succ_connection_id && r.succ_source_object_id) {
      ident.set(r.succ_id, { object: r.object, connectionId: r.succ_connection_id, sourceObjectId: r.succ_source_object_id });
    }
    if (r.succ_ptr && r.succ_ptr_connection_id && r.succ_ptr_source_object_id) {
      ident.set(r.succ_ptr, {
        object: r.object,
        connectionId: r.succ_ptr_connection_id,
        sourceObjectId: r.succ_ptr_source_object_id,
      });
    }
  }

  // The served id of each record before and after; edges old → new from the provider rows.
  const successors = new Map<string, string[]>();
  const covered = new Set<string>();
  const explained = new Set<string>(); // merged rows that one of their members' staged rows touches
  const addEdge = (from: string, to: string): void => {
    const list = successors.get(from) ?? [];
    if (!list.includes(to)) list.push(to);
    successors.set(from, list);
  };
  interface State {
    r: Row;
    merged: boolean;
    servedBefore: boolean;
    servedAfter: boolean;
  }
  const states: State[] = [];
  for (const r of rows) {
    const merged = isMerged(r.source_object_id);
    const before =
      r.first_op === "insert" ? null : r.served_before ? r.row_id : merged ? null : r.shadowed_before ?? null;
    const servedAfter = r.present && r.live && r.ptr == null;
    let after: string | null = servedAfter ? r.row_id : null;
    if (!merged && r.present && r.live && r.ptr && r.ptr_served) after = r.ptr;
    if (!merged) {
      if (r.shadowed_before) explained.add(r.shadowed_before);
      if (r.ptr) explained.add(r.ptr);
      // `changes.replaces`: a record that is gone continues as the live record that names it.
      if (before !== null && after === null && r.succ_id) {
        if (r.succ_served) after = r.succ_id;
        else if (r.succ_ptr && r.succ_ptr_served) after = r.succ_ptr;
      }
      if (before !== null && after !== null && before !== after) addEdge(before, after);
    }
    states.push({ r, merged, servedBefore: before === r.row_id, servedAfter });
  }

  const entries: Entry[] = [];
  const own = (r: Row, kind: PublishedKind, fields: string | null): Entry => ({
    kind,
    object: r.object,
    rowId: r.row_id,
    connectionId: r.connection_id,
    sourceObjectId: r.source_object_id,
    fields,
  });
  // Gone: replaced by each successor, or removed.
  for (const s of states) {
    if (!(s.servedBefore && !s.servedAfter)) continue;
    const next = (successors.get(s.r.row_id) ?? []).filter((y) => y !== s.r.row_id && ident.has(y));
    if (next.length > 0) {
      for (const y of next) {
        const to = ident.get(y) as Ident;
        covered.add(y);
        entries.push({
          kind: "replaced",
          object: to.object,
          rowId: y,
          connectionId: to.connectionId,
          sourceObjectId: to.sourceObjectId,
          fields: JSON.stringify({ id: [s.r.row_id, y] }),
        });
      }
    } else if (!s.merged || explained.has(s.r.row_id)) {
      entries.push(own(s.r, "removed", null));
    }
  }
  // New: appeared or returned, unless it is the successor of something gone.
  for (const s of states) {
    if (!(!s.servedBefore && s.servedAfter) || covered.has(s.r.row_id)) continue;
    if (s.merged) {
      if (explained.has(s.r.row_id)) entries.push(own(s.r, "appeared", null));
      continue;
    }
    const wasRemoved = s.r.first_op !== "insert" && s.r.shadowed_before == null;
    entries.push(wasRemoved ? own(s.r, "returned", s.r.changed_fields) : own(s.r, "appeared", null));
  }
  // Served on both sides: changed, when a compared field differs.
  for (const s of states) {
    if (!(s.servedBefore && s.servedAfter) || s.r.changed_fields == null) continue;
    if (s.merged && !explained.has(s.r.row_id)) continue;
    entries.push(own(s.r, "changed", s.r.changed_fields));
  }

  if (entries.length > 0) {
    const ins = await client.query<{ kind: PublishedKind }>(
      `insert into change_log (user_id, connection_id, sector, object, row_id, source_object_id, kind, fields)
       select $1, e.connection_id, e.sector, e.object, e.row_id, e.source_object_id, e.kind, e.fields::jsonb
         from unnest($2::uuid[], $3::text[], $4::text[], $5::uuid[], $6::text[], $7::text[], $8::text[])
              with ordinality as e(connection_id, sector, object, row_id, source_object_id, kind, fields, n)
        where exists (select 1 from connectors c where c.id = e.connection_id)
        order by e.n
       returning kind`,
      [
        userId,
        entries.map((e) => e.connectionId),
        entries.map((e) => sectorOf(e.object)),
        entries.map((e) => e.object),
        entries.map((e) => e.rowId),
        entries.map((e) => e.sourceObjectId),
        entries.map((e) => e.kind),
        entries.map((e) => e.fields),
      ],
    );
    for (const r of ins.rows) counts[r.kind]++;
  }
  return { records: rows.length, entries: counts };
}
