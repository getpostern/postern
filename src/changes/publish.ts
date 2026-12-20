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
// published as new before the join. One statement takes:
//   * every row whose transaction had finished at the reconcile's FIRST snapshot (taken right after its
//     lock), which every pass then saw;
//   * every visible row of a record the reconcile itself wrote, of a member of a merged row it wrote,
//     and of a record linked to one of those by the object's `changes.replaces` field.
// For each record that is all of its visible staged rows, so what is taken is a PREFIX of the record's
// history; its order is `seq`, compared in SQL as the bigint it is. The state after is read from the
// rows in the same statement, so it is the state those rows end in. A failed reconcile rolls back, and
// the stage keeps everything for the next one.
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

let cachedSql: string | null = null;

/** The one statement that takes the staged rows and reads the state they end in. Built from the REGISTRY. */
function takeSql(): string {
  if (cachedSql) return cachedSql;
  const objs = stagedObjects();
  const linked = objs
    .filter((o) => o.replaces)
    .map((o) => {
      const t = qi(o.table);
      const f = qi(o.replaces as string);
      return `select q.id as row_id
                from change_log_stage s
                join ${t} q on q.connection_id = s.connection_id and q.${f} = s.source_object_id
               where s.user_id = $1 and s.object = ${ql(o.object)} and s.row_id in (select row_id from seed0)
              union
              select p.id
                from change_log_stage s
                join ${t} q on q.id = s.row_id
                join ${t} p on p.connection_id = q.connection_id and p.source_object_id = q.${f}
               where s.user_id = $1 and s.object = ${ql(o.object)} and s.row_id in (select row_id from seed0)`;
    });
  const cur = objs.map((o) => {
    const t = qi(o.table);
    return `select x.id as row_id, x.connection_id, x.source_object_id, x.deleted_at is null as live,
                   x.shadowed_by_id as ptr,
                   (u.id is not null and u.deleted_at is null and u.shadowed_by_id is null) as ptr_served,
                   u.connection_id as ptr_connection_id, u.source_object_id as ptr_source_object_id
              from rec
              join ${t} x on x.id = rec.row_id and rec.object = ${ql(o.object)}
              left join ${t} u on u.id = x.shadowed_by_id`;
  });
  const succ = objs
    .filter((o) => o.replaces)
    .map((o) => {
      const t = qi(o.table);
      const f = qi(o.replaces as string);
      return `select rec.row_id, q.id as succ_id, q.shadowed_by_id is null as succ_served,
                     q.connection_id as succ_connection_id, q.source_object_id as succ_source_object_id,
                     q.shadowed_by_id as succ_ptr,
                     (u.id is not null and u.deleted_at is null and u.shadowed_by_id is null) as succ_ptr_served,
                     u.connection_id as succ_ptr_connection_id, u.source_object_id as succ_ptr_source_object_id
                from rec
                join lateral (
                  select q.* from ${t} q
                   where q.connection_id = rec.last_connection_id and q.${f} = rec.last_source_object_id
                     and q.deleted_at is null
                   order by q.id limit 1
                ) q on rec.object = ${ql(o.object)}
                left join ${t} u on u.id = q.shadowed_by_id`;
    });
  cachedSql = `
    with own as (select pg_current_xact_id_if_assigned() as x),
    written as (
      select distinct s.row_id, s.source_object_id like '${UNION_SOID_PREFIX}%' as merged
        from change_log_stage s cross join own
       where s.user_id = $1 and s.txid = own.x
    ),
    seed0 as (
      select s.row_id from change_log_stage s
       where s.user_id = $1 and pg_visible_in_snapshot(s.txid, $2::pg_snapshot)
      union
      select row_id from written
      union
      select s.row_id from change_log_stage s
       where s.user_id = $1
         and (s.shadowed_before in (select w.row_id from written w where w.merged)
              or s.shadowed_after in (select w.row_id from written w where w.merged))
    ),
    seed as (
      select row_id from seed0
      ${linked.map((l) => `union ${l}`).join("\n")}
    ),
    taken as (
      delete from change_log_stage s
       where s.user_id = $1 and s.row_id in (select row_id from seed)
      returning s.seq, s.object, s.row_id, s.connection_id, s.source_object_id, s.op, s.served_before,
                s.shadowed_before, s.fields
    ),
    rec as (
      select t.object, t.row_id,
             (array_agg(t.op order by t.seq))[1] as first_op,
             (array_agg(t.served_before order by t.seq))[1] as served_before,
             (array_agg(t.shadowed_before order by t.seq))[1] as shadowed_before,
             (array_agg(t.connection_id order by t.seq desc))[1] as last_connection_id,
             (array_agg(t.source_object_id order by t.seq desc))[1] as last_source_object_id
        from taken t
       group by t.object, t.row_id
    ),
    pairs as (
      select t.row_id, e.key,
             (array_agg(e.value -> 0 order by t.seq))[1] as b,
             (array_agg(e.value -> 1 order by t.seq desc))[1] as a
        from taken t cross join lateral jsonb_each(t.fields) e
       group by t.row_id, e.key
    ),
    rules as (select * from unnest($3::text[], $4::text[], $5::text[]) as r(object, key, role)),
    diff as (
      select p.row_id,
             jsonb_object_agg(p.key, jsonb_build_array(p.b, p.a)) filter (where r.role = 'real') as real_d,
             jsonb_object_agg(p.key, jsonb_build_array(p.b, p.a)) filter (where r.role = 'dates') as dates_d
        from pairs p
        join rec on rec.row_id = p.row_id
        join rules r on r.object = rec.object and r.key = p.key
       where p.b is distinct from p.a
       group by p.row_id
    ),
    cur as (${cur.join("\nunion all\n")}),
    succ as (${succ.length > 0 ? succ.join("\nunion all\n") : "select null::uuid as row_id, null::uuid as succ_id, null::boolean as succ_served, null::uuid as succ_connection_id, null::text as succ_source_object_id, null::uuid as succ_ptr, null::boolean as succ_ptr_served, null::uuid as succ_ptr_connection_id, null::text as succ_ptr_source_object_id where false"})
    select rec.object, rec.row_id, rec.first_op, rec.served_before, rec.shadowed_before,
           coalesce(cur.connection_id, rec.last_connection_id) as connection_id,
           coalesce(cur.source_object_id, rec.last_source_object_id) as source_object_id,
           cur.row_id is not null as present, coalesce(cur.live, false) as live,
           cur.ptr, coalesce(cur.ptr_served, false) as ptr_served, cur.ptr_connection_id, cur.ptr_source_object_id,
           case when diff.real_d is not null then (diff.real_d || coalesce(diff.dates_d, '{}'::jsonb))::text end
             as changed_fields,
           succ.succ_id, succ.succ_served, succ.succ_connection_id, succ.succ_source_object_id,
           succ.succ_ptr, succ.succ_ptr_served, succ.succ_ptr_connection_id, succ.succ_ptr_source_object_id
      from rec
      left join cur on cur.row_id = rec.row_id
      left join diff on diff.row_id = rec.row_id
      left join succ on succ.row_id = rec.row_id
     order by rec.object, rec.row_id`;
  return cachedSql;
}

function ruleArrays(): [string[], string[], string[]] {
  const objects: string[] = [];
  const keys: string[] = [];
  const roles: string[] = [];
  const add = (object: string, key: string, role: "real" | "dates"): void => {
    objects.push(object);
    keys.push(key);
    roles.push(role);
  };
  for (const o of stagedObjects()) {
    for (const k of o.real) add(o.object, k, "real");
    for (const k of o.dates) add(o.object, k, "dates");
  }
  return [objects, keys, roles];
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
  const [objects, keys, roles] = ruleArrays();
  const res = await client.query<Row>(takeSql(), [userId, snapshot, objects, keys, roles]);
  const rows = res.rows;
  const sectors = new Map(stagedObjects().map((o) => [o.object, o.sector]));
  const sectorOf = (object: string): string => {
    const sector = sectors.get(object);
    if (!sector) throw new Error(`finance publish: staged object ${JSON.stringify(object)} is not in the REGISTRY`);
    return sector;
  };
  const isMerged = (soid: string): boolean => soid.startsWith(UNION_SOID_PREFIX);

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

  const counts: Record<PublishedKind, number> = { appeared: 0, changed: 0, removed: 0, returned: 0, replaced: 0 };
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
