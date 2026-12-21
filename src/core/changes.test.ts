// get_changes' edge checks that need no database: the sealed cursor codec and the `since` parser. The database
// suite (changes.db.test.ts) drives the same inputs through core, REST and MCP; this file keeps the two
// checks guarded where that suite does not run. All data is invented.

import { describe, it, expect } from "vitest";
import { randomBytes } from "node:crypto";
import { ALL_SECTORS } from "../auth/index.js";
import {
  CHANGE_KINDS,
  CURSOR_CHARS,
  CURSOR_KIND_BITS,
  CURSOR_SECTOR_BITS,
  MAX_CURSOR_CHARS,
  decodeCursor,
  encodeCursor,
  parseSince,
  type ChangeCursor,
} from "./changes.js";
import { QueryValidationError } from "./query.js";

// The cursor's key is passed in here, so this file needs no vault (and never writes a key file).
const KEY = randomBytes(32);
const USER = "5d1f0c2a-7b3e-4a9d-8c61-2e4f9a0b7c13";
const GEN = "0b6f3a52-4c1e-4f7a-9d2b-5e8c1a7f3d90";
const seal = (c: ChangeCursor, user = USER, key = KEY) => encodeCursor(c, user, key);
const open = (s: string, user = USER, key = KEY) => decodeCursor(s, user, key);
const at = (txid: string, seq: string, told = "0", filter = { sectors: "*", kinds: "*" }): ChangeCursor => ({
  position: { generation: GEN, txid, seq },
  told,
  filter,
});
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

describe("decodeCursor: a cursor is either one Postern made for this user, or null (answered as reset)", () => {
  it("round-trips a cursor, with the sectors its told value speaks for", () => {
    const c = {
      position: { generation: GEN, txid: "12345678", seq: "56789012" },
      told: "77654321",
      toldFor: ["contacts", "calendar"],
      filter: { sectors: "*", kinds: "removed" },
    };
    const text = seal(c);
    expect(open(text)).toEqual(c);
    // Opaque: one length, one alphabet, and none of its numbers or names in it. (Each part is long enough
    // that random text holds it by chance about once in 10^12 runs; a two-digit part did once in 20.)
    expect(text).toHaveLength(CURSOR_CHARS);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    for (const part of ["12345678", "56789012", "77654321", "removed", GEN.slice(0, 8)]) expect(text).not.toContain(part);
    // Without toldFor, the sectors the cursor follows.
    const named = { position: c.position, told: "0", filter: { sectors: "calendar,contacts", kinds: "*" } };
    expect(open(seal(named))?.toldFor).toEqual(["contacts", "calendar"]);
    const kinds = at("1", "0", "0", { sectors: "calendar,contacts,mail", kinds: "appeared,changed,removed,replaced" });
    expect(open(seal(kinds))?.filter).toEqual(kinds.filter);
  });

  // Mutation: reorder CURSOR_SECTOR_BITS or CURSOR_KIND_BITS, or add a sector or kind without a bit. A
  // reordered list makes a cursor in an agent's hands follow, or look told about, what it never did.
  it("gives every sector and every kind a bit, and never moves one", () => {
    expect(CURSOR_SECTOR_BITS.slice(0, 6)).toEqual(["finance", "health", "mail", "contacts", "calendar", "home"]);
    for (const s of ALL_SECTORS) expect(CURSOR_SECTOR_BITS, s).toContain(s);
    expect(new Set(CURSOR_SECTOR_BITS).size).toBe(CURSOR_SECTOR_BITS.length);
    expect(CURSOR_SECTOR_BITS.length).toBeLessThanOrEqual(16); // two bytes
    expect(CURSOR_KIND_BITS.slice(0, 5)).toEqual(["appeared", "changed", "removed", "returned", "replaced"]);
    for (const k of CHANGE_KINDS) expect(CURSOR_KIND_BITS, k).toContain(k);
    expect(CURSOR_KIND_BITS.length).toBeLessThanOrEqual(8); // one byte
  });

  // Mutation: the seq check after the seal opens removed (isSeqText) — a sealed seq past a bigint then
  // decodes, and Postgres refuses it at the cast (a 500 over REST, Postgres's own words over MCP).
  it("takes every number up to the range of its Postgres type, and nothing past it", () => {
    const max64 = "18446744073709551615";
    expect(open(seal(at(max64, "0")))?.position.txid).toBe(max64); // xid8 max
    expect(open(seal(at("1", "0", max64)))?.told).toBe(max64);
    expect(open(seal(at("1", "9223372036854775807")))?.position.seq).toBe("9223372036854775807"); // bigint max
    expect(open(seal(at("1", "9223372036854775808")))).toBeNull();
    expect(open(seal(at("1", max64)))).toBeNull();
    // Past 64 bits nothing can be sealed at all.
    expect(() => seal(at("18446744073709551616", "0"))).toThrow();
  });

  it("refuses any other shape", () => {
    const text = seal(at("1", "0"));
    for (const bad of [
      "",
      "c1.x",
      `c1.${GEN}.1.0`, // the first build's forms
      `c1.${GEN}.1.0.0.*.*`,
      `c1.${GEN}.1.0.0.0.*.*`,
      `c2.${GEN}.1.0.0.0.*.*`,
      `${text}.extra`,
      `${text}=`,
      `${text.slice(0, -1)}=`,
      ` ${text.slice(1)}`,
      `${text.slice(0, 50)}.${text.slice(51)}`,
      `${text.slice(0, 50)}+${text.slice(51)}`,
      `${text.slice(0, 50)}/${text.slice(51)}`,
      `${text.slice(0, 50)}é${text.slice(51)}`,
      `${text.slice(0, 50)}\u0000${text.slice(51)}`,
      text.toUpperCase(),
      "A".repeat(CURSOR_CHARS),
      "a".repeat(600),
    ]) {
      expect(open(bad), bad.slice(0, 60)).toBeNull();
    }
  });

  // Mutations: the tag not checked (the GCM `final` skipped: a changed byte then opens as other numbers);
  // the user left out of the associated data; a cursor sealed under another key taken.
  it("opens only unchanged, for its own user, under its own key", () => {
    const c = at("123456", "789", "0", { sectors: "contacts", kinds: "*" });
    const text = seal(c);
    expect(open(text)).toEqual({ ...c, toldFor: ["contacts"] });
    expect(open(text, "8b2c4e1f-0a3d-4c5e-9f7a-1b2c3d4e5f60")).toBeNull(); // another user
    expect(open(text, USER, randomBytes(32))).toBeNull(); // another installation, or a rotated key
    // Every character, changed to every other character of the alphabet.
    let tried = 0;
    for (let i = 0; i < text.length; i++) {
      for (const ch of BASE64URL) {
        if (ch === text[i]) continue;
        tried++;
        const changed = `${text.slice(0, i)}${ch}${text.slice(i + 1)}`;
        if (open(changed) !== null) throw new Error(`opened with character ${i} changed to ${ch}`);
      }
    }
    expect(tried).toBe(CURSOR_CHARS * 63);
    // Cut or made longer, by whole groups of characters too.
    for (const n of [1, 4, 8, 50, 99]) expect(open(text.slice(0, n))).toBeNull();
    for (const tail of ["A", "AAAA", text]) expect(open(text + tail)).toBeNull();
    // Parts of two honest cursors swapped (version, nonce, sealed fields, tag). Both are random where they
    // differ, so a cut where they agree gives one of them back whole: that is not a swap, and is left out,
    // so the cases are the same in every run whatever the two nonces drew.
    const other = seal(at("123456", "790", "0", { sectors: "contacts", kinds: "*" }));
    let swapped = 0;
    for (let cut = 1; cut < CURSOR_CHARS; cut++) {
      for (const x of [text.slice(0, cut) + other.slice(cut), other.slice(0, cut) + text.slice(cut)]) {
        if (x === text || x === other) continue;
        swapped++;
        expect(open(x), `cut at ${cut}`).toBeNull();
      }
    }
    expect(swapped).toBeGreaterThan(150); // all but the few cuts inside the version's characters
  });

  // Mutation: a fixed nonce. One position then always seals to one text, and two positions share every
  // character their fields share.
  it("seals one position to unrelated texts each time", () => {
    const c = at("123456", "789");
    const texts = Array.from({ length: 20 }, () => seal(c));
    expect(new Set(texts).size).toBe(texts.length);
    for (let i = 1; i < texts.length; i++) {
      const same = [...texts[0]].filter((ch, j) => texts[i][j] === ch).length;
      expect(same).toBeLessThan(CURSOR_CHARS / 4); // about 1 in 64 by chance, and the version's first character
    }
    expect(CURSOR_CHARS).toBeLessThanOrEqual(MAX_CURSOR_CHARS);
  });
});

describe("parseSince: a real instant in a sane range, or a refusal an agent can act on", () => {
  const NOW = Date.parse("2026-12-20T12:00:00Z");
  const refused = (raw: unknown) => {
    try {
      parseSince(raw, NOW);
    } catch (e) {
      expect(e).toBeInstanceOf(QueryValidationError);
      return (e as Error).message;
    }
    throw new Error(`taken: ${String(raw)}`);
  };

  it("takes ISO-8601 with a zone, and gives the instant back in UTC", () => {
    expect(parseSince("2026-12-01T09:00:00Z", NOW)).toBe("2026-12-01T09:00:00.000Z");
    expect(parseSince("2026-12-01T10:00:00+01:00", NOW)).toBe("2026-12-01T09:00:00.000Z");
    expect(parseSince("2026-12-01T03:30-05:30", NOW)).toBe("2026-12-01T09:00:00.000Z");
    expect(parseSince("2026-12-01t09:00:00z", NOW)).toBe("2026-12-01T09:00:00.000Z");
    // A fraction past milliseconds is cut, never rounded up: the start can only move earlier.
    expect(parseSince("2026-12-01T09:00:00.123999999Z", NOW)).toBe("2026-12-01T09:00:00.123Z");
    expect(parseSince("2024-02-29T00:00:00Z", NOW)).toBe("2024-02-29T00:00:00.000Z"); // a leap day
    expect(parseSince("2000-02-29T00:00:00Z", NOW)).toBe("2000-02-29T00:00:00.000Z"); // 400 years
    expect(parseSince("1970-01-01T00:00:00Z", NOW)).toBe("1970-01-01T00:00:00.000Z");
    expect(parseSince("2026-12-20T12:04:00Z", NOW)).toBe("2026-12-20T12:04:00.000Z"); // a clock a little ahead
  });

  // Mutation: parseSince replaced by the first build's `Date.parse` test — it takes "1", rolls 30 February
  // over to March, and passes years Postgres refuses.
  it("refuses what is not an ISO time with a zone", () => {
    for (const raw of ["1", "2026-12-01", "2026-12-01T09:00:00", "2026-12-01 09:00:00Z", "-010000-01-01T00:00:00Z", "+275760-09-13T00:00:00.000Z", "yesterday", "", 5, null, {}]) {
      expect(refused(raw)).toMatch(/^since must be an ISO-8601 time with a time zone, like 2026-12-01T09:00:00Z/);
    }
  });

  it("refuses a date or time that does not exist, instead of rolling it over", () => {
    for (const raw of ["2026-02-30T00:00:00Z", "2025-02-29T00:00:00Z", "1900-02-29T00:00:00Z", "2026-04-31T00:00:00Z", "2026-13-01T00:00:00Z", "2026-00-10T00:00:00Z", "2026-12-01T24:00:00Z", "2026-12-01T09:60:00Z", "2026-12-01T23:59:60Z", "2026-12-01T09:00:00+24:00", "2026-12-01T09:00:00+01:60"]) {
      expect(refused(raw)).toMatch(/^since names a time that does not exist/);
    }
  });

  it("refuses a time before 1970 or more than a few minutes after the server's clock, and says what to do", () => {
    for (const raw of ["0000-01-01T00:00:00Z", "0001-01-01T00:00:00Z", "0080-01-01T00:00:00Z", "1969-12-31T23:59:59Z"]) {
      expect(refused(raw)).toMatch(/^since must be on or after 1970-01-01T00:00:00Z.*To read everything the record still holds/);
    }
    for (const raw of ["2026-12-20T12:06:00Z", "2999-01-01T00:00:00Z"]) {
      expect(refused(raw)).toMatch(/^since is in the future \(the server's time is 2026-12-20T12:00:00.000Z\).*start from now/);
    }
  });
});
