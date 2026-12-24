// THE READ OF CONNECTION HEALTH from a position (ADR 0047; design note docs/specs/when-a-source-goes-quiet.design.md,
// sections 4 to 6). The core function that every way of telling `connections.health` maps onto: a poll answers
// with it, a stream counts with it, a saved request builds its wake-up from it. A wake-up lists exactly what this
// read returns from the same position for the same key at that moment.
//
// WHAT IT READS. The present word of each connection (`connection_health`, written only by the check in
// src/wake/health-check.ts), and each word's place in one order. A position is a mark into that order and the
// sectors it was last answered for:
//   * a sector it was answered for: every connection of it whose word changed after the mark, whatever the word
//     (`delivering` again, `removed`), each connection once, with its present word;
//   * a sector it was not answered for (a start, a reset, a sector the key gets back after a look without it): the
//     BASELINE, every connection of it that is not `delivering`, and never a removal (ADR 0047 decision 8).
//     `baseline` names those sectors. Every look narrows the position it gives back to the sectors it follows; a
//     position held across the time a sector was away, with no look in between, reads that sector from its mark.
// A start with no position answers nothing and owes the baseline: it is the next answer, never the answer that
// starts, so a client that drops the events of a "start from now" answer loses nothing.
//
// BOUNDED WITHOUT PAGES. One row per connection, so an answer names each of the user's connections at most once:
// the same bound as describe_context, which lists them all with more in each.
//
// GRANTS, AS FOR A READ. AuthContext first; every named sector is checked before any SQL, in the read's own words;
// left out, the sectors followed are those the key is granted now. Every statement is scoped to the user and to
// the sectors followed. An entry carries a connection id, a sector, a word and a time: never a place of the order,
// never a label, an account or an error.
//
// THE POSITION IS SEALED like a get_changes cursor (src/core/changes.ts), under a key of its own purpose, for its
// user: `base64url(version ‖ nonce ‖ AES-256-GCM(fields) ‖ tag)`, 57 bytes, 76 characters. The fields, 28 bytes:
//   generation 16   the record's generation (`change_log_meta`): a restore from a backup resets every position.
//   mark 8          a place of the order (0: none).
//   answered 2      the sectors it was last answered for, as bits of CURSOR_SECTOR_BITS.
//   reserved 2      zero.
// A position that does not open, of another generation, ahead of every place handed out, or below the horizon of its
// own user and one of the sectors it was answered for (a removal it may have missed was pruned) is a RESET: no
// entries, `reset: true`, and the baseline next. Horizons are kept per user and sector, so nothing that another user
// or another sector does can reset a position.

import { pool } from "../db.js";
import { AccessDenied, assertSector, ALL_SECTORS, type AuthContext } from "../auth/index.js";
import { aeadOpen, aeadSeal } from "../secrets/aead.js";
import { purposeKey } from "../secrets/key.js";
import { timed } from "../obs/duration.js";
import { CursorKeyUnavailable } from "./errors.js";
import { QueryValidationError } from "./query.js";
import { CURSOR_SECTOR_BITS } from "./changes.js";
import { HEALTH_WORDS, type HealthWord } from "./health-word.js";

/** One connection in an answer: exactly these four facts. */
export interface HealthEntry {
  connection_id: string;
  sector: string;
  word: HealthWord;
  /** When Postern recorded this word (ISO 8601). */
  at: string;
}

export interface HealthRead {
  /** Ordered as the words were recorded. */
  entries: HealthEntry[];
  /** The sectors this answer is the baseline for: it lists every connection of them that is not `delivering`. */
  baseline: string[];
  /** The position after this answer. */
  cursor: string;
  /** The position given could not be continued: nothing is listed, and the next answer is the baseline. */
  reset: boolean;
}

export interface HealthParams {
  cursor?: string | null;
  sectors?: unknown;
}

const VERSION = 1;
const PURPOSE = "connections.health position";
const FIELDS_BYTES = 28;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SEALED_BYTES = 1 + NONCE_BYTES + FIELDS_BYTES + TAG_BYTES; // 57, a multiple of 3
/** Every position's length. */
export const HEALTH_CURSOR_CHARS = (SEALED_BYTES / 3) * 4;
const TEXT = /^[A-Za-z0-9_-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What a position holds. */
export interface HealthPosition {
  generation: string;
  mark: string;
  answered: string[];
}

function key(): Buffer {
  try {
    return purposeKey(PURPOSE);
  } catch (err) {
    process.stderr.write(`[pci-gateway] connections.health: the vault key could not be resolved: ${err instanceof Error ? err.message : String(err)}\n`);
    throw new CursorKeyUnavailable("Reading the health of connections");
  }
}

const aad = (userId: string): string => `postern ${PURPOSE} v${VERSION} user ${userId}`;

function bitsOf(sectors: readonly string[]): number {
  let m = 0;
  for (const s of sectors) {
    const bit = CURSOR_SECTOR_BITS.indexOf(s);
    if (bit < 0) throw new Error(`health position: '${s}' has no bit (add it at the end of CURSOR_SECTOR_BITS)`);
    m |= 1 << bit;
  }
  return m;
}

/** Seal a position for `userId`. `k` is for tests. */
export function encodeHealthCursor(p: HealthPosition, userId: string, k?: Buffer): string {
  if (!UUID.test(p.generation)) throw new Error("health position: the generation is not a uuid");
  const f = Buffer.alloc(FIELDS_BYTES);
  Buffer.from(p.generation.replace(/-/g, ""), "hex").copy(f, 0);
  f.writeBigUInt64BE(BigInt(p.mark), 16);
  f.writeUInt16BE(bitsOf(p.answered), 24);
  const { ciphertext, nonce } = aeadSeal(k ?? key(), f, aad(userId));
  const sealed = Buffer.concat([Buffer.of(VERSION), nonce, ciphertext]);
  if (sealed.length !== SEALED_BYTES) throw new Error("health position: unexpected sealed length");
  return sealed.toString("base64url");
}

/** The position `s` holds, when Postern sealed it for `userId` with this installation's key; null otherwise. */
export function decodeHealthCursor(s: unknown, userId: string, k?: Buffer): HealthPosition | null {
  if (typeof s !== "string" || s.length !== HEALTH_CURSOR_CHARS || !TEXT.test(s)) return null;
  const sealed = Buffer.from(s, "base64url");
  if (sealed.length !== SEALED_BYTES || sealed[0] !== VERSION || sealed.toString("base64url") !== s) return null;
  const used = k ?? key(); // outside the try: a vault with no usable key is loud, not a reset
  let f: Buffer;
  try {
    f = aeadOpen(used, sealed.subarray(1 + NONCE_BYTES), sealed.subarray(1, 1 + NONCE_BYTES), aad(userId));
  } catch {
    return null; // not sealed by this key for this user
  }
  if (f.length !== FIELDS_BYTES || f.readUInt16BE(26) !== 0) return null;
  const bits = f.readUInt16BE(24);
  if (bits >>> CURSOR_SECTOR_BITS.length !== 0) return null;
  const hex = f.subarray(0, 16).toString("hex");
  return {
    generation: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    mark: f.readBigUInt64BE(16).toString(),
    answered: CURSOR_SECTOR_BITS.filter((_s, bit) => (bits & (1 << bit)) !== 0),
  };
}

/** The most names a `sectors` list may hold, and the longest name: checked before anything walks the list. */
export const MAX_SECTORS = 16;
const MAX_SECTOR_CHARS = 64;

/**
 * The sectors a read follows: those named (each checked first, in the read's own words: `get_changes`), or every
 * sector the key is granted now. Throws before any SQL.
 */
export function healthSectors(ctx: AuthContext, sectors: unknown): string[] {
  if (sectors === undefined) return ALL_SECTORS.filter((s) => ctx.grantedSectors.has(s) && CURSOR_SECTOR_BITS.includes(s)).sort();
  if (!Array.isArray(sectors) || sectors.length === 0) {
    throw new QueryValidationError("sectors must name at least one sector (omit it for every granted sector)");
  }
  // Bounded here, before anything walks the list, whatever the caller's own parser checked.
  if (sectors.length > MAX_SECTORS) throw new QueryValidationError(`sectors may name at most ${MAX_SECTORS} sectors`);
  for (const s of sectors) {
    if (typeof s !== "string") throw new QueryValidationError("sectors takes sector names");
    if (s.length > MAX_SECTOR_CHARS) throw new QueryValidationError(`sectors takes sector names of at most ${MAX_SECTOR_CHARS} characters`);
    assertSector(ctx, s); // the permission check, first, for every named sector
    if (s.includes(".")) throw new QueryValidationError(`sectors takes bare sector names (${s.split(".")[0]}, not ${s})`);
    // A sector a position cannot name (a build that knows a sector no position has a bit for) is a refusal of
    // the arguments, never a fault that repeats at every look.
    if (!CURSOR_SECTOR_BITS.includes(s)) throw new QueryValidationError(`sectors: ${s} cannot be followed for health`);
  }
  return [...new Set(sectors as string[])].sort();
}

const CALM = HEALTH_WORDS[0];
// The words a baseline lists: every word but the calm one and a removal (a start knows nothing to remove).
const BASELINE_WORDS = HEALTH_WORDS.filter((w) => w !== CALM && w !== "removed");

interface Facts {
  generation: string | null;
  handed: string;
  /** The highest horizon of the caller's user over the sectors its position was answered for. */
  horizon: string;
  top: string;
}

/**
 * Read the health of the connections this key may see, from a position. One statement, so the rows, the newest
 * place, the generation, the places handed out and the horizons are read in one snapshot.
 *
 * Every look narrows: the position it gives back was answered for the sectors this look follows, and no other.
 * A sector the key does not hold now is dropped from it, so when the key gets that sector back, the next look
 * gives that sector the baseline (ADR 0047 decision 8). A position held across that time with no look in between
 * still names the sector, and reads its words from the mark, as a get_changes position reads the gap.
 */
export async function readHealth(ctx: AuthContext, params: HealthParams = {}): Promise<HealthRead> {
  const followed = healthSectors(ctx, params.sectors);
  if (params.cursor !== undefined && params.cursor !== null && typeof params.cursor !== "string") {
    throw new QueryValidationError("cursor must be a string");
  }
  if (followed.length === 0) throw new AccessDenied(undefined, undefined, "this key is granted no sector");
  return timed("readHealth", { sectors: followed.length }, () => readFrom(ctx, followed, params.cursor ?? null));
}

async function readFrom(ctx: AuthContext, followed: string[], given: string | null): Promise<HealthRead> {
  const opened = given === null ? null : decodeHealthCursor(given, ctx.userId);
  const answered = opened ? followed.filter((s) => opened.answered.includes(s)) : [];
  const fresh = opened ? followed.filter((s) => !answered.includes(s)) : [];
  const mark = opened?.mark ?? "0";
  const r = await pool.query<Facts & { rows: Array<{ connection_id: string; sector: string; word: HealthWord; since: string }> | null }>(
    `with facts as (
       select (select generation::text from change_log_meta where id = 1) as generation,
              (select case when is_called then last_value else 0 end from connection_health_place)::text as handed,
              -- Too old is decided from the caller's own user and the sectors its position was answered for, and from
              -- nothing else: another user's or another sector's prune never moves it.
              (select coalesce(max(place), 0) from connection_health_horizons where user_id = $1 and sector = any($2::text[]))::text as horizon,
              -- The newest committed place of the whole order (an index read): one writer at a time gives out places
              -- and commits before the next, so every place up to it is committed and in this snapshot. Not the
              -- sequence's last value, which can be a place of a check that has not committed yet. Never below a
              -- horizon of the caller's own followed sectors, so a position handed out is never too old at once.
              greatest((select max(place) from connection_health where place is not null),
                       (select max(place) from connection_health_horizons where user_id = $1 and sector = any($6::text[])),
                       0)::text as top
     )
     select f.*,
            (select json_agg(json_build_object('connection_id', h.connection_id, 'sector', h.sector, 'word', h.word,
                                               'since', to_char(h.since at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                             order by h.place)
               from connection_health h
              where h.user_id = $1 and h.place is not null
                and ((h.sector = any($2::text[]) and h.place > $4::bigint)
                  or (h.sector = any($3::text[]) and h.word = any($5::text[])))) as rows
       from facts f`,
    [ctx.userId, answered, fresh, mark, BASELINE_WORDS, followed],
  );
  const facts = r.rows[0];
  const generation = facts.generation;
  if (generation === null) throw new Error("connections.health: no generation yet (the start-up check has not run)");
  const top = facts.top;
  const restart = (reset: boolean): HealthRead => ({
    entries: [],
    baseline: [],
    cursor: encodeHealthCursor({ generation, mark: top, answered: [] }, ctx.userId),
    reset,
  });
  if (given === null) return restart(false);
  if (opened === null || !continues(opened, generation, facts.handed, facts.horizon)) return restart(true);
  const entries: HealthEntry[] = (facts.rows ?? []).map((x) => ({ connection_id: x.connection_id, sector: x.sector, word: x.word, at: x.since }));
  const next = BigInt(top) > BigInt(mark) ? top : mark;
  return { entries, baseline: fresh, cursor: encodeHealthCursor({ generation, mark: next, answered: followed }, ctx.userId), reset: false };
}

/** Can a read continue from this position: the same generation, not ahead of every place, not below its horizon? */
function continues(p: HealthPosition, generation: string, handed: string, horizon: string): boolean {
  return p.generation === generation && BigInt(p.mark) <= BigInt(handed) && BigInt(p.mark) >= BigInt(horizon);
}

/** What the cheap question answers: whether there is something to tell, and the position to keep. */
export interface HealthLook {
  changed: boolean;
  /**
   * The position after this look, which the caller keeps in place of the one it gave: the same mark, answered for
   * only the sectors this look follows. Keeping it is what makes a sector that is taken away and given back get the
   * baseline (ADR 0047 decision 8). The same text when nothing narrowed.
   */
  cursor: string;
}

/** What the cheap question reads, for one user, in one statement: enough to answer it for any of its positions. */
interface LookFacts {
  generation: string | null;
  handed: string;
  /** The newest place of each sector's words, of this user. */
  tops: Record<string, string>;
  /** The horizon of each sector, of this user. */
  horizons: Record<string, string>;
}

async function lookFacts(userId: string): Promise<LookFacts> {
  const r = await pool.query<LookFacts>(
    `select (select generation::text from change_log_meta where id = 1) as generation,
            (select case when is_called then last_value else 0 end from connection_health_place)::text as handed,
            (select coalesce(json_object_agg(t.sector, t.top), '{}') from
               (select sector, max(place)::text as top from connection_health where user_id = $1 and place is not null group by sector) t) as tops,
            (select coalesce(json_object_agg(sector, place::text), '{}') from connection_health_horizons where user_id = $1) as horizons`,
    [userId],
  );
  return r.rows[0];
}

const big = (v: string | undefined): bigint => BigInt(v ?? "0");

/**
 * The cheap question from one position, on facts already read: true when a word of a followed sector changed after
 * the mark, when a baseline is owed, or when the position cannot be continued. The position it hands back is
 * narrowed to the sectors followed now.
 */
function lookOn(facts: LookFacts | null, userId: string, followed: string[], given: string | null): HealthLook & { facts: boolean } {
  const opened = given === null ? null : decodeHealthCursor(given, userId);
  if (given === null || opened === null) return { changed: true, cursor: given ?? "", facts: false };
  const covered = opened.answered.filter((s) => followed.includes(s));
  const cursor = covered.length === opened.answered.length ? given : encodeHealthCursor({ ...opened, answered: covered }, userId);
  if (followed.some((s) => !covered.includes(s))) return { changed: true, cursor, facts: false };
  if (!facts) return { changed: false, cursor, facts: true }; // the caller reads the facts and asks again
  const mark = BigInt(opened.mark);
  const changed =
    facts.generation !== opened.generation ||
    mark > big(facts.handed) ||
    covered.some((s) => mark < big(facts.horizons[s]) || big(facts.tops[s]) > mark);
  return { changed, cursor, facts: false };
}

/**
 * The cheap question a stream and the wake tick ask before they read: is there anything to tell from this
 * position? True when a word of a followed sector changed after the mark, when a baseline is owed, or when the
 * position cannot be continued (then the read says so). It is a look: the position it gives back is narrowed to
 * the sectors followed now, even when there is nothing to tell. One indexed statement, or none.
 */
export async function healthChangedAfter(ctx: AuthContext, params: HealthParams): Promise<HealthLook> {
  const followed = healthSectors(ctx, params.sectors);
  const given = typeof params.cursor === "string" ? params.cursor : null;
  const first = lookOn(null, ctx.userId, followed, given);
  if (!first.facts) return { changed: first.changed, cursor: first.cursor };
  const again = lookOn(await lookFacts(ctx.userId), ctx.userId, followed, given);
  return { changed: again.changed, cursor: again.cursor };
}

/** One saved request's question for the tick: its key now, the sectors it follows, and the positions to look from. */
export interface HealthAsk {
  ctx: AuthContext;
  sectors: string[] | undefined;
  cursors: (string | null)[];
}

/** The tick's answer for one request: a look from each position, the sectors followed, and a position past every word now. */
export type HealthAnswer = { looks: HealthLook[]; followed: string[]; probe: string } | { error: unknown };

/**
 * The cheap question for every live health request of ONE user, in one statement however many requests the user
 * has (the wake tick asks once per user, never once per request). Each answer is what `healthChangedAfter` would
 * say from each of its positions; a request whose arguments are refused gets its error and costs no other its look.
 * `probe` is a position answered for the sectors followed, past every word recorded now: the tick keeps it to tell
 * a new word from one it has already seen.
 */
export async function healthLooksOfUser(userId: string, asks: HealthAsk[]): Promise<HealthAnswer[]> {
  const facts = asks.length > 0 ? await lookFacts(userId) : null;
  return asks.map((a): HealthAnswer => {
    try {
      if (a.ctx.userId !== userId) throw new AccessDenied(undefined, undefined, "another user's request");
      const followed = healthSectors(a.ctx, a.sectors);
      if (followed.length === 0) throw new AccessDenied(undefined, undefined, "this key is granted no sector");
      const looks = a.cursors.map((c) => {
        const l = lookOn(facts, userId, followed, c);
        return { changed: l.changed, cursor: l.cursor };
      });
      if (facts === null || facts.generation === null) throw new Error("connections.health: no generation yet (the start-up check has not run)");
      let mark = 0n;
      for (const s of followed) for (const v of [facts.tops[s], facts.horizons[s]]) if (big(v) > mark) mark = big(v);
      return { looks, followed, probe: encodeHealthCursor({ generation: facts.generation, mark: mark.toString(), answered: followed }, userId) };
    } catch (error) {
      return { error };
    }
  });
}
