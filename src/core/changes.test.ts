// get_changes' edge checks that need no database: the cursor codec and the `since` parser. The database
// suite (changes.db.test.ts) drives the same inputs through core, REST and MCP; this file keeps the two
// checks guarded where that suite does not run. All data is invented.

import { describe, it, expect } from "vitest";
import { ALL_SECTORS } from "../auth/index.js";
import { CURSOR_SECTOR_BITS, decodeCursor, encodeCursor, parseSince } from "./changes.js";
import { QueryValidationError } from "./query.js";

const GEN = "0b6f3a52-4c1e-4f7a-9d2b-5e8c1a7f3d90";
const at = (txid: string, seq: string, told = "0", sectors = "*", kinds = "*", mask = "0") =>
  `c1.${GEN}.${txid}.${seq}.${told}.${mask}.${sectors}.${kinds}`;

describe("decodeCursor: a cursor is either one Postern could have given, or null (answered as reset)", () => {
  it("round-trips a cursor, with the sectors its told value speaks for", () => {
    const c = {
      position: { generation: GEN, txid: "1234", seq: "56" },
      told: "77",
      toldFor: ["contacts", "calendar"],
      filter: { sectors: "*", kinds: "removed" },
    };
    expect(encodeCursor(c)).toBe(`c1.${GEN}.1234.56.77.18.*.removed`); // contacts = bit 3, calendar = bit 4
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
    // Without toldFor, the sectors the cursor follows.
    const named = { position: c.position, told: "0", filter: { sectors: "calendar,contacts", kinds: "*" } };
    expect(decodeCursor(encodeCursor(named))?.toldFor).toEqual(["contacts", "calendar"]);
  });

  // Mutation: reorder CURSOR_SECTOR_BITS, or add a sector to the REGISTRY without a bit. A reordered list
  // makes a cursor in an agent's hands look told about a sector it never was.
  it("gives every sector a bit, and never moves one", () => {
    expect(CURSOR_SECTOR_BITS.slice(0, 6)).toEqual(["finance", "health", "mail", "contacts", "calendar", "home"]);
    for (const s of ALL_SECTORS) expect(CURSOR_SECTOR_BITS, s).toContain(s);
    expect(new Set(CURSOR_SECTOR_BITS).size).toBe(CURSOR_SECTOR_BITS.length);
  });

  // Mutation: isXid8Text / isSeqText reduced to the digit test — the out-of-range numbers then decode, and
  // Postgres refuses them at the cast (a 500 over REST, Postgres's own words over MCP).
  it("takes every number up to the range of its Postgres type, and nothing past it", () => {
    expect(decodeCursor(at("18446744073709551615", "0"))).not.toBeNull(); // xid8 max
    expect(decodeCursor(at("18446744073709551616", "0"))).toBeNull();
    expect(decodeCursor(at("99999999999999999999", "0"))).toBeNull();
    expect(decodeCursor(at("1", "9223372036854775807"))).not.toBeNull(); // bigint max
    expect(decodeCursor(at("1", "9223372036854775808"))).toBeNull();
    expect(decodeCursor(at("1", "0", "18446744073709551616"))).toBeNull();
    expect(decodeCursor(at("1", "0", "-1"))).toBeNull();
    expect(decodeCursor(at("123456789012345678901", "0"))).toBeNull(); // 21 digits
  });

  it("refuses any other shape", () => {
    for (const bad of [
      "",
      "c1.x",
      `c1.${GEN}.1.0`, // the first build's four parts
      `c1.${GEN}.1.0.0.*.*`, // the seven parts before the told-for mask
      `c2.${GEN}.1.0.0.0.*.*`,
      `c1.${GEN.toUpperCase()}.1.0.0.0.*.*`,
      at("1", "0", "0", "*", "*", "G"),
      at("1", "0", "0", "*", "*", "12345"),
      at("1", "0", "0", "*", "*", ""),
      at("1", "0", "0", "weather"), // a sector this build does not know
      at("1", "0", "0", "Contacts"),
      at("1", "0", "0", "contacts,"),
      at("1", "0", "0", "*", "nope"),
      at("1", "0", "0", "*", ""),
      `${at("1", "0")}.extra`,
      at("1", "0", "0", "a".repeat(600)),
    ]) {
      expect(decodeCursor(bad), bad.slice(0, 60)).toBeNull();
    }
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
