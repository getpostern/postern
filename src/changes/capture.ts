// The record of changes: the capture triggers, GENERATED from the REGISTRY (ADR 0042).
//
// WHY A TRIGGER. Every path that writes a domain row must record what changed, in the same transaction
// as the change. The writers are many and some are hand-written (the runner's batched upsert, the
// tombstone and the sweep, every Home Assistant statement, the finance dedup, the push ingest, and the
// `shadowed_by_id … on delete set null` foreign key, which rewrites rows with no statement in our code).
// One AFTER ROW trigger per domain table catches all of them, and future ones, by construction. The entry
// is written by the statement that changed the row, so the row and its entry commit or roll back together.
//
// WHY GENERATED. "A new sector is a new table plus a REGISTRY entry and nothing more." The trigger for a
// table is derived from its REGISTRY entry: the compared columns are `fields` (minus the row's identity
// and the declared engine markers) plus the named jsonb columns (never `raw`); `changes.datesOnly` fields
// only travel with a real change; `changes.historyTime` decides what is loaded history. Identifiers come
// from the REGISTRY only and are checked against a strict pattern before they are quoted into SQL.
//
// WHEN IT RUNS. `ensureChangeCapture` runs inside the migrator's step, under the migrator's advisory lock
// (src/db/migrate.ts), on every start of every process. It compares the generated definitions with the
// catalog first and does NOTHING when they are equal: no DDL, no lock on any domain table. Two processes
// starting together serialize on the lock; the second finds nothing to do.
//
// WHAT IS NOT NEWS (the rules the generated body applies, in this order):
//   1. The quiet switch (src/changes/quiet.ts): a transaction that stamped its OWN transaction id into
//      `postern.changes_quiet` records nothing. A value left on a pooled connection by mistake names a
//      transaction that has ended, so it can never silence a later one.
//   2. A hard DELETE records nothing (erase, disconnect, cascades: the entries go with the data).
//   3. A write that changes no compared column records nothing (the row is still written in full).
//   4. First load: until the connection's first load is over (`change_log_load.loaded`, a fact that
//      src/changes/first-load.ts holds and an erase resets — never `last_synced_at`), it records nothing.
//   5. History: an APPEARANCE dated (historyTime) more than CHANGE_BOUNDS.historyGraceDays before the
//      connection was created records nothing, unless the writing transaction holds an `appeared` stamp
//      for this table and connection (its writer declared that claim, so its claims decide: rule 6); nor
//      does one dated before `change_log_load.history_before` (a push source: its first push; a source
//      whose history is still arriving: the day before its first load), until `history_loading_until`
//      when that is set.
//   6. A claim (src/changes/claim.ts): an `appeared` or `removed` entry for a row the writing
//      transaction named in its stamp (its own transaction id, this table, this connection, this row's
//      source_object_id) as not news. Read only for a row about to be recorded, and only the setting of
//      that row's kind: a write that claims nothing pays one setting read beside the entry it inserts
//      anyway. `changed` and `returned` never read one, so nothing can claim them. A staged (finance)
//      object never claims: the runner refuses it (`claimRefusal`), and the stage body reads no stamp.
//
// FINANCE IS STAGED. For `serveDeduped` tables the agent must hear about the SERVED view, which only the
// dedup decides, after the rows are written. Their triggers write `change_log_stage` instead, and the
// dedup publishes it at the end of its own transaction (src/changes/publish.ts). Rules 4 and 5 apply to a
// provider row at write time, exactly as above; a merged (`union:`) row is always staged and judged by
// its members at publish. Engine markers are not compared; the served-ness inputs (`deleted_at`,
// `shadowed_by_id`) and the identity moves of a merged row (`connection_id`, `source_object_id`) are, and
// each staged row carries the merged row that hid it before and after.

import { randomUUID } from "node:crypto";
import type { ClientBase } from "pg";
import { REGISTRY, type SectorSchema } from "../core/schema.js";
import { CHANGE_BOUNDS } from "./bounds.js";
import { CLAIM_SETTINGS, claimMatchSql } from "./claim.js";

/** The one trigger name, on every domain table. */
export const CAPTURE_TRIGGER = "postern_capture";
/** Prefixes this module owns in the schema. Anything else is never touched. */
const OWNED_FUNCTION_PREFIXES = ["postern_capture_", "postern_change_"];

/** First line of every generated body: what it is and who owns it. Part of the compared text. */
// v6: the mail piece (v4) and the calendar piece (v5) each removed the 7-day rule from one object; the
// merged REGISTRY has neither, so a database that ran either build, or neither, gets the new bodies once.
const STAMP = "-- postern change capture v6: generated from the REGISTRY by src/changes/capture.ts. Never edit by hand.";

const IDENT = /^[a-z_][a-z0-9_]*$/;

/** A REGISTRY identifier, checked, then double-quoted. Throws on anything outside the strict pattern. */
function qi(name: string): string {
  if (!IDENT.test(name)) throw new Error(`change capture: refusing identifier ${JSON.stringify(name)}`);
  return `"${name}"`;
}

/** A REGISTRY word used as a SQL string literal (sector/object/column names), checked first. */
function ql(word: string): string {
  if (!IDENT.test(word)) throw new Error(`change capture: refusing literal ${JSON.stringify(word)}`);
  return `'${word}'`;
}

export interface CaptureFunction {
  name: string;
  /** Argument list as pg_get_function_identity_arguments prints it. */
  args: string;
  /** As pg_get_function_result prints it. */
  returns: string;
  language: "plpgsql" | "sql";
  /** pg_proc.provolatile. */
  volatility: "i" | "v";
  body: string;
}

export interface CaptureTable {
  key: string;
  table: string;
  sector: string;
  object: string;
  /** true for serveDeduped (finance) tables: they write change_log_stage, never change_log. */
  staged: boolean;
  fn: CaptureFunction;
}

/** The compared columns for one REGISTRY object, split by role. Exported for the tests. */
export function compareColumns(key: string, s: SectorSchema): {
  real: string[];
  dates: string[];
  jsonb: string[];
  historyTime: string | null;
} {
  const rules = s.changes ?? {};
  const fieldNames = Object.keys(s.fields);
  const declared = [...(rules.datesOnly ?? []), ...(rules.engineMarkers ?? [])];
  if (rules.historyTime) declared.push(rules.historyTime);
  if (rules.replaces) declared.push(rules.replaces);
  declared.push(...(rules.sourceRefs ?? []));
  for (const f of declared) {
    if (!fieldNames.includes(f)) throw new Error(`change capture: ${key}.changes names ${f}, which is not a field`);
  }
  if (rules.historyTime && s.fields[rules.historyTime] !== "timestamptz") {
    throw new Error(`change capture: ${key}.changes.historyTime must be a timestamptz field`);
  }
  if (rules.replaces && s.fields[rules.replaces] !== "text") {
    throw new Error(`change capture: ${key}.changes.replaces must be a text field`);
  }
  const skip = new Set(["id", "source_object_id", ...(rules.datesOnly ?? []), ...(rules.engineMarkers ?? [])]);
  return {
    real: fieldNames.filter((f) => !skip.has(f)),
    dates: [...(rules.datesOnly ?? [])],
    jsonb: (s.jsonb ?? []).filter((c) => c !== "raw"),
    historyTime: rules.historyTime ?? null,
  };
}

/** One "if this column differs, add its before/after pair" line. jsonb columns diff by top-level key. */
function diffLine(col: string, kind: "scalar" | "jsonb"): string {
  const c = qi(col);
  const pair =
    kind === "jsonb"
      ? `postern_change_keys(OLD.${c}, NEW.${c})`
      : `postern_change_pair(to_jsonb(OLD.${c}), to_jsonb(NEW.${c}))`;
  return `    IF OLD.${c} IS DISTINCT FROM NEW.${c} THEN d := d || jsonb_build_object(${ql(col)}, ${pair}); END IF;`;
}

function sectorOf(key: string): string {
  const dot = key.indexOf(".");
  return dot === -1 ? key : key.slice(0, dot);
}

const QUIET_CHECK = [
  "  IF quiet IS NOT NULL AND quiet <> '' AND quiet = pg_current_xact_id()::text THEN",
  "    RETURN NULL;",
  "  END IF;",
];

/** The body for a table whose changes go straight into change_log. */
function logBody(key: string, s: SectorSchema): string {
  const cols = compareColumns(key, s);
  const sector = ql(sectorOf(key));
  const object = ql(s.object);
  const lines: string[] = [
    "DECLARE",
    "  quiet text := current_setting('postern.changes_quiet', true);",
    "  kind text;",
    "  d jsonb := '{}'::jsonb;",
    "  c record;",
    "  cl text;",
    "  own boolean := false;",
    "BEGIN",
    `  ${STAMP}`,
    ...QUIET_CHECK,
    "  IF TG_OP = 'DELETE' THEN",
    "    RETURN NULL;",
    "  END IF;",
    "  IF TG_OP = 'INSERT' THEN",
    "    IF NEW.deleted_at IS NOT NULL THEN",
    "      RETURN NULL;",
    "    END IF;",
    "    kind := 'appeared';",
    "  ELSIF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN",
    "    kind := 'removed';",
    "  ELSIF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NOT NULL THEN",
    "    RETURN NULL;",
    "  ELSE",
    ...cols.real.map((f) => diffLine(f, "scalar")),
    ...cols.jsonb.map((f) => diffLine(f, "jsonb")),
    "    IF OLD.deleted_at IS NOT NULL THEN",
    "      kind := 'returned';",
    "    ELSIF d = '{}'::jsonb THEN",
    "      RETURN NULL;",
    "    ELSE",
    "      kind := 'changed';",
    "    END IF;",
  ];
  if (cols.dates.length > 0) {
    lines.push("    IF d <> '{}'::jsonb THEN", ...cols.dates.map((f) => "  " + diffLine(f, "scalar")), "    END IF;");
  }
  lines.push("  END IF;");
  if (cols.historyTime) {
    lines.push(
      "  SELECT k.created_at, l.loaded, l.history_before, l.history_loading_until INTO c",
      "    FROM connectors k LEFT JOIN change_log_load l ON l.connection_id = k.id",
      "   WHERE k.id = NEW.connection_id;",
    );
  } else {
    lines.push("  SELECT l.loaded INTO c FROM change_log_load l WHERE l.connection_id = NEW.connection_id;");
  }
  lines.push("  IF c.loaded IS NOT TRUE THEN", "    RETURN NULL;", "  END IF;");
  // Rules 5 and 6. Each kind reads only its own setting, and only for its own kind. `own`: the stamp is
  // this transaction's, for this table and this row's connection; only then is the row's id hashed.
  const match = claimMatchSql(s.table); // checks the name against the same strict pattern
  const setting = (k: "appeared" | "removed"): string[] => {
    const name = CLAIM_SETTINGS[k];
    if (!/^postern\.[a-z_]+$/.test(name)) throw new Error(`change capture: refusing setting ${JSON.stringify(name)}`);
    return [
      `    cl := current_setting('${name}', true);`,
      "    IF cl IS NOT NULL AND cl <> '' THEN",
      `      own := ${match.head};`,
      "    END IF;",
    ];
  };
  const listed = ["    IF own THEN", `      IF ${match.listed} THEN`, "        RETURN NULL;", "      END IF;", "    END IF;"];
  lines.push("  IF kind = 'appeared' THEN", ...setting("appeared"));
  if (cols.historyTime) {
    const t = `NEW.${qi(cols.historyTime)}`;
    lines.push(
      `    IF NOT own AND ${t} < c.created_at - interval '${CHANGE_BOUNDS.historyGraceDays} days' THEN`,
      "      RETURN NULL;",
      "    END IF;",
      `    IF ${t} < c.history_before AND (c.history_loading_until IS NULL OR c.history_loading_until > now()) THEN`,
      "      RETURN NULL;",
      "    END IF;",
    );
  }
  lines.push(...listed, "  ELSIF kind = 'removed' THEN", ...setting("removed"), ...listed, "  END IF;");
  lines.push(
    "  INSERT INTO change_log (user_id, connection_id, sector, object, row_id, source_object_id, kind, fields)",
    `  VALUES (NEW.user_id, NEW.connection_id, ${sector}, ${object}, NEW.id, NEW.source_object_id, kind, NULLIF(d, '{}'::jsonb));`,
    "  RETURN NULL;",
    "END",
  );
  return lines.join("\n");
}

/**
 * The first-load and history rules (4 and 5) for one STAGED row, as generated SQL: the stage trigger
 * applies them to provider rows only (a merged row is judged by its members when the dedup publishes).
 * The log trigger has its own copy, which also reads claims (rule 6); a staged object never claims.
 * Both read `history_loading_until` the same way. `insertTest` is the SQL condition that the write is an
 * appearance.
 */
function newsRules(cols: ReturnType<typeof compareColumns>, insertTest: string, indent: string): string[] {
  const lines: string[] = [];
  // The first-load fact (src/changes/first-load.ts). No row: not loaded. Only an object with a history
  // date needs the connection itself (its creation time); every other one reads the one small row.
  if (cols.historyTime) {
    lines.push(
      "SELECT k.created_at, l.loaded, l.history_before, l.history_loading_until INTO c",
      "  FROM connectors k LEFT JOIN change_log_load l ON l.connection_id = k.id",
      " WHERE k.id = NEW.connection_id;",
    );
  } else {
    lines.push("SELECT l.loaded INTO c FROM change_log_load l WHERE l.connection_id = NEW.connection_id;");
  }
  lines.push("IF c.loaded IS NOT TRUE THEN", "  RETURN NULL;", "END IF;");
  if (cols.historyTime) {
    const t = `NEW.${qi(cols.historyTime)}`;
    lines.push(
      `IF ${insertTest} AND (${t} < c.created_at - interval '${CHANGE_BOUNDS.historyGraceDays} days'`,
      `    OR (${t} < c.history_before AND (c.history_loading_until IS NULL OR c.history_loading_until > now()))) THEN`,
      "  RETURN NULL;",
      "END IF;",
    );
  }
  return lines.map((l) => indent + l);
}

/** A deleted row's compared values, as `{field: [value, null]}` in the stage's own encoding. */
function lastValues(cols: ReturnType<typeof compareColumns>): string {
  const scalar = [...cols.real, ...cols.dates].filter((f) => !cols.jsonb.includes(f));
  const parts = [
    ...scalar.map((f) => `${ql(f)}, postern_change_pair(to_jsonb(OLD.${qi(f)}), NULL)`),
    ...cols.jsonb.map((f) => `${ql(f)}, postern_change_pair(OLD.${qi(f)}, NULL)`),
  ];
  if (parts.length === 0) return "NULL";
  // jsonb_build_object takes at most 100 arguments: 50 fields.
  if (parts.length > 50) throw new Error("change capture: more than 50 compared fields on a staged table");
  return `jsonb_build_object(${parts.join(", ")})`;
}

/**
 * The body for a serveDeduped (finance) table: every real difference is STAGED for the dedup to publish
 * (src/changes/publish.ts). A PROVIDER row is staged only when it is news by the same rules 4 and 5 as
 * the log trigger, judged at write time: a staged provider row is always news, so a reconcile that fails
 * and publishes later can never turn a first load into news. A MERGED row (the reserved `union:`
 * namespace, which ingest refuses to providers) is always staged: whether it is news depends on its
 * members, and only the publish has them in hand. Each staged row carries the merged row that hid it
 * before and after the write, which is how the publish tells a join from a new record.
 */
function stageBody(key: string, s: SectorSchema): string {
  const cols = compareColumns(key, s);
  const object = ql(s.object);
  const insert = (rec: "OLD" | "NEW", op: string, before: string, after: string, fields: string, shb: string, sha: string): string[] => [
    "  INSERT INTO change_log_stage (user_id, connection_id, object, row_id, source_object_id, op, served_before, served_after, fields, shadowed_before, shadowed_after)",
    `  VALUES (${rec}.user_id, ${rec}.connection_id, ${object}, ${rec}.id, ${rec}.source_object_id, ${op}, ${before}, ${after}, ${fields}, ${shb}, ${sha});`,
  ];
  const lines: string[] = [
    "DECLARE",
    "  quiet text := current_setting('postern.changes_quiet', true);",
    "  op text;",
    "  sb boolean;",
    "  shb uuid;",
    "  d jsonb := '{}'::jsonb;",
    "  c record;",
    "BEGIN",
    `  ${STAMP}`,
    ...QUIET_CHECK,
    "  IF TG_OP = 'DELETE' THEN",
    // A real row is hard-deleted only by erase/disconnect/cascade (its entries go with it); a merged
    // row is hard-deleted by the dedup itself, and that is what the publish step must see.
    "    IF OLD.source_object_id NOT LIKE 'union:%' THEN",
    "      RETURN NULL;",
    "    END IF;",
    // It carries the row's last values ([value, null] per compared field): the publish compares them
    // with the rows that serve the record next (a `replaced` says which served values differ).
    "  " + insert("OLD", "'delete'", "OLD.deleted_at IS NULL AND OLD.shadowed_by_id IS NULL", "false", lastValues(cols), "OLD.shadowed_by_id", "NULL").join("\n  "),
    "    RETURN NULL;",
    "  END IF;",
    "  IF TG_OP = 'INSERT' THEN",
    // A tombstone for a record Postern never held is nothing (the log trigger's rule too).
    "    IF NEW.deleted_at IS NOT NULL THEN",
    "      RETURN NULL;",
    "    END IF;",
    "    op := 'insert';",
    "  ELSE",
    "    op := 'update';",
    "    sb := OLD.deleted_at IS NULL AND OLD.shadowed_by_id IS NULL;",
    "    shb := OLD.shadowed_by_id;",
    ...cols.real.map((f) => diffLine(f, "scalar")),
    ...cols.jsonb.map((f) => diffLine(f, "jsonb")),
    // Served-ness and identity: not REGISTRY fields, but exactly what the publish step decides on.
    ...["deleted_at", "shadowed_by_id", "connection_id", "source_object_id"].map((f) => diffLine(f, "scalar")),
    "    IF d = '{}'::jsonb THEN",
    "      RETURN NULL;",
    "    END IF;",
    ...cols.dates.map((f) => diffLine(f, "scalar")),
    "  END IF;",
    "  IF NEW.source_object_id NOT LIKE 'union:%' THEN",
    ...newsRules(cols, "op = 'insert'", "    "),
    "  END IF;",
    ...insert("NEW", "op", "sb", "NEW.deleted_at IS NULL AND NEW.shadowed_by_id IS NULL", "NULLIF(d, '{}'::jsonb)", "shb", "NEW.shadowed_by_id"),
    "  RETURN NULL;",
    "END",
  ];
  return lines.join("\n");
}

/** The shared helpers every generated body calls. `maxValueBytes` is baked in. */
export function captureHelpers(): CaptureFunction[] {
  const max = CHANGE_BOUNDS.maxValueBytes;
  return [
    {
      name: "postern_change_value",
      args: "v jsonb",
      returns: "jsonb",
      language: "sql",
      volatility: "i",
      body: [
        STAMP,
        "SELECT CASE",
        "  WHEN v IS NULL THEN 'null'::jsonb",
        `  WHEN octet_length(v::text) > ${max} THEN jsonb_build_object('omitted', true, 'bytes', octet_length(v::text))`,
        "  ELSE v",
        "END",
      ].join("\n"),
    },
    {
      name: "postern_change_pair",
      args: "b jsonb, a jsonb",
      returns: "jsonb",
      language: "sql",
      volatility: "i",
      body: [STAMP, "SELECT jsonb_build_array(postern_change_value(b), postern_change_value(a))"].join("\n"),
    },
    {
      // Two objects diff by top-level key ({key: [before, after]} for the keys that differ); anything
      // else (an array, a scalar, a null on one side) is one whole [before, after] pair.
      name: "postern_change_keys",
      args: "b jsonb, a jsonb",
      returns: "jsonb",
      language: "plpgsql",
      volatility: "i",
      body: [
        "DECLARE",
        "  r jsonb := '{}'::jsonb;",
        "  k text;",
        "BEGIN",
        `  ${STAMP}`,
        "  IF jsonb_typeof(b) IS DISTINCT FROM 'object' OR jsonb_typeof(a) IS DISTINCT FROM 'object' THEN",
        "    RETURN postern_change_pair(b, a);",
        "  END IF;",
        "  FOR k IN SELECT jsonb_object_keys(b) UNION SELECT jsonb_object_keys(a) LOOP",
        "    IF (b -> k) IS DISTINCT FROM (a -> k) THEN",
        "      r := r || jsonb_build_object(k, postern_change_pair(b -> k, a -> k));",
        "    END IF;",
        "  END LOOP;",
        "  RETURN r;",
        "END",
      ].join("\n"),
    },
  ];
}

/** One generated trigger function per REGISTRY table. */
export function captureTables(): CaptureTable[] {
  return Object.entries(REGISTRY).map(([key, s]) => {
    qi(s.table);
    const staged = s.serveDeduped === true;
    return {
      key,
      table: s.table,
      sector: sectorOf(key),
      object: s.object,
      staged,
      fn: {
        name: `postern_capture_${s.table}`,
        args: "",
        returns: "trigger",
        language: "plpgsql",
        volatility: "v",
        body: staged ? stageBody(key, s) : logBody(key, s),
      },
    };
  });
}

function createFunctionSql(f: CaptureFunction): string {
  const vol = f.volatility === "i" ? "IMMUTABLE" : "VOLATILE";
  // The dollar tag cannot occur in a generated body (bodies are built from checked identifiers only).
  return `CREATE OR REPLACE FUNCTION ${qi(f.name)}(${f.args}) RETURNS ${f.returns} LANGUAGE ${f.language} ${vol} AS $postern$${f.body}$postern$`;
}

function createTriggerSql(t: CaptureTable): string {
  return (
    `CREATE OR REPLACE TRIGGER ${qi(CAPTURE_TRIGGER)} AFTER INSERT OR UPDATE OR DELETE ON ${qi(t.table)} ` +
    `FOR EACH ROW EXECUTE FUNCTION ${qi(t.fn.name)}()`
  );
}

// pg_trigger.tgtype bits: ROW 1 | INSERT 4 | DELETE 8 | UPDATE 16, and no BEFORE (2) / INSTEAD (64).
const TGTYPE_AFTER_IUD_ROW = 1 | 4 | 8 | 16;

/** What `ensureChangeCapture` would execute: [] when the database already matches the REGISTRY. */
export async function planChangeCapture(client: ClientBase): Promise<string[]> {
  const helpers = captureHelpers();
  const tables = captureTables();
  const wanted = [...helpers, ...tables.map((t) => t.fn)];

  // Catalog reads only: pg_proc / pg_trigger / pg_class. No lock is taken on any domain table.
  const fnRes = await client.query<{
    proname: string;
    prosrc: string;
    args: string;
    result: string;
    provolatile: string;
    lanname: string;
  }>(
    `select p.proname, p.prosrc, pg_get_function_identity_arguments(p.oid) as args,
            pg_get_function_result(p.oid) as result, p.provolatile, l.lanname
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       join pg_language l on l.oid = p.prolang
      where n.nspname = current_schema()
        and (p.proname like 'postern\\_capture\\_%' or p.proname like 'postern\\_change\\_%')`,
  );
  const have = new Map(fnRes.rows.map((r) => [r.proname, r]));

  const trgRes = await client.query<{
    relname: string;
    fn: string;
    tgtype: number;
    tgenabled: string;
    tgattr: string;
    noqual: boolean;
  }>(
    `select c.relname, p.proname as fn, t.tgtype::int as tgtype, t.tgenabled::text as tgenabled,
            t.tgattr::text as tgattr, t.tgqual is null as noqual
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_namespace n on n.oid = c.relnamespace
       join pg_proc p on p.oid = t.tgfoid
      where not t.tgisinternal and n.nspname = current_schema() and t.tgname = $1`,
    [CAPTURE_TRIGGER],
  );
  const haveTrg = new Map(trgRes.rows.map((r) => [r.relname, r]));

  const ddl: string[] = [];
  const wantedTables = new Set(tables.map((t) => t.table));

  // Stray triggers first (a table that left the REGISTRY), then stray owned functions.
  for (const r of trgRes.rows) {
    if (!wantedTables.has(r.relname)) ddl.push(`DROP TRIGGER IF EXISTS ${qi(CAPTURE_TRIGGER)} ON ${qi(r.relname)}`);
  }
  for (const f of wanted) {
    const h = have.get(f.name);
    const same =
      h &&
      h.prosrc === f.body &&
      h.args === f.args &&
      h.result === f.returns &&
      h.provolatile === f.volatility &&
      h.lanname === f.language;
    if (!same) ddl.push(createFunctionSql(f));
  }
  for (const t of tables) {
    const h = haveTrg.get(t.table);
    const same =
      h && h.fn === t.fn.name && h.tgtype === TGTYPE_AFTER_IUD_ROW && h.tgenabled === "O" && h.tgattr === "" && h.noqual;
    if (!same) ddl.push(createTriggerSql(t));
  }
  const wantedNames = new Set(wanted.map((f) => f.name));
  for (const r of fnRes.rows) {
    if (wantedNames.has(r.proname)) continue;
    if (!OWNED_FUNCTION_PREFIXES.some((p) => r.proname.startsWith(p))) continue;
    ddl.push(`DROP FUNCTION IF EXISTS ${qi(r.proname)}(${r.args})`);
  }
  return ddl;
}

/**
 * Bring the capture triggers in line with the REGISTRY, then run the restore check. Called by the
 * migrator INSIDE its advisory lock, on the migrator's own connection. Fail-closed: throws on error.
 */
export async function ensureChangeCapture(client: ClientBase): Promise<{ ddl: number; record: RecordCheck }> {
  const ddl = await planChangeCapture(client);
  if (ddl.length > 0) {
    await client.query("begin");
    try {
      for (const stmt of ddl) await client.query(stmt);
      await client.query("commit");
    } catch (e) {
      await client.query("rollback").catch(() => {});
      throw e;
    }
  }
  const record = await checkRecordAfterRestore(client);
  return { ddl: ddl.length, record };
}

// ── The restore check ────────────────────────────────────────────────────────────────────────────────
//
// A logical backup (pg_dump, the documented backup) restored onto a fresh cluster starts the cluster's
// transaction ids again, and an older dump restored in place takes the entry sequence back. Either way a
// position handed out before the restore would silently skip or repeat entries. So:
//
//   * The record keeps a GENERATION (a random uuid, never a counter: a counter restored from an older dump
//     could come back to a value already handed out). Every position carries it.
//   * Row 2 of change_log_meta holds the system `xmin` of row 1. Only this function writes either row. A
//     restore re-inserts both rows, which gives row 1 a new xmin, so the two no longer agree. A restart,
//     a VACUUM (FULL), CLUSTER or pg_upgrade keeps xmin, so they still agree.
//   * Second guard, per the design: a stored transaction id that is ahead of the cluster.
//
// Either signal empties the record and starts a new generation. Positions from before are then refused as
// too old by checkPosition (src/changes/position.ts), which also refuses a position whose sequence number
// is ahead of the sequence (the in-place case, should the meta rows ever survive one).

export type RecordCheck = "unchanged" | "initialised" | "restore-detected";

async function checkRecordAfterRestore(client: ClientBase): Promise<RecordCheck> {
  const meta = await client.query<{ id: number; generation: string | null; witness: string | null; xmin: string }>(
    `select id, generation::text as generation, witness, xmin::text as xmin from change_log_meta order by id`,
  );
  const row1 = meta.rows.find((r) => r.id === 1);
  const row2 = meta.rows.find((r) => r.id === 2);
  const witnessHolds = !!row1?.generation && !!row2 && row2.witness === row1.xmin;
  if (witnessHolds && !(await storedTxidAhead(client))) return "unchanged";

  const outcome: RecordCheck = meta.rows.length === 0 ? "initialised" : "restore-detected";
  await client.query("begin");
  try {
    if (outcome === "restore-detected") {
      await client.query("truncate change_log, change_log_stage, change_log_horizon");
    }
    await client.query("delete from change_log_meta");
    await client.query("insert into change_log_meta (id, generation) values (1, $1)", [randomUUID()]);
    await client.query(
      "insert into change_log_meta (id, witness) select 2, xmin::text from change_log_meta where id = 1",
    );
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  }
  if (outcome === "restore-detected") {
    process.stderr.write(
      "[pci-gateway] change record: the database was restored from a backup — the record of changes was " +
        "emptied and every earlier position will be answered as too old\n",
    );
  }
  return outcome;
}

/** Is any stored entry's transaction id at or past the cluster's next one? One index probe per (user, sector). */
async function storedTxidAhead(client: ClientBase): Promise<boolean> {
  const sectors = [...new Set(Object.keys(REGISTRY).map(sectorOf))];
  const res = await client.query<{ ahead: boolean }>(
    `select exists (
       select 1
         from users u
         cross join unnest($1::text[]) as s(sector)
         cross join lateral (
           select l.txid from change_log l
            where l.user_id = u.id and l.sector = s.sector
            order by l.txid desc, l.seq desc limit 1
         ) newest
        where newest.txid >= pg_snapshot_xmax(pg_current_snapshot())
     ) as ahead`,
    [sectors],
  );
  return res.rows[0]?.ahead === true;
}
