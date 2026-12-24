// Pure-logic tests for the records group — the finding-critical rules stated as functions so they
// are provable without a DOM. Covers #78 (the third decision state), #61's SERVED paging reach and
// sector filter, and the erase scope → body/copy mapping (#74 / the #17 lesson).

// TIMEZONE PIN (mother, 2026-07-25, adversarial-review BLOCKER 2). `ledgerStamp` exists to read the
// LOCAL calendar day; the mutation it guards against is `getMonth()/getDate()` -> the UTC getters. In a
// UTC process the two agree, so the guard cannot fail — and CI is `ubuntu-latest` with no TZ pinned
// anywhere (not this file, not vitest.config.ts, not the workflow). The test was therefore vacuous in
// the ONE environment that gates a merge. Set before any Date is constructed.
process.env.TZ = "America/Los_Angeles";

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { AUDIT_LIMIT_DEFAULT, AUDIT_LIMIT_MAX, SECTORS, type AuditRow, type ConnectorStatus } from "../../api/types";
import {
  AUDIT_TOOLS,
  DECISION_FILTERS,
  LEDGER_EXPORT_COLUMNS,
  LEDGER_NO_CURSOR_REASON,
  LEDGER_NO_PAGING_REASON,
  LEDGER_PAGE_SIZE,
  SECTOR_FILTERS,
  argsCell,
  argsWithValues,
  auditRowsToCsv,
  decisionFilterParam,
  decisionState,
  formatArgs,
  ledgerExportFilename,
  ledgerExportNote,
  ledgerReach,
  ledgerStamp,
  prettyArgs,
  sectorFilterCaveat,
  sinceParam,
} from "./ledger";
import {
  ERASE_FINISH_LATER,
  ERASE_NO_UNDO,
  ERASE_PLAID_ALL,
  ERASE_PLAID_ONE,
  ERASE_PUSHED_ALL,
  ERASE_PUSHED_ONE,
  ERASE_REMOVED_ALL,
  ERASE_REMOVED_ONE,
  ERASE_STILL_LINKED,
  ERASE_STILL_LINKED_PAUSED,
  ERASE_STREAM_ALL,
  ERASE_STREAM_ONE,
  ERASE_TOKEN,
  ERASE_UNSEEN_ONE,
  bankOutcomeLine,
  eraseBodyFrom,
  eraseConsequence,
  eraseReach,
  eraseTargetReady,
  erasedLine,
  type EraseReach,
} from "./erase";
import { providerKindLine } from "./settings";

function conn(over: Partial<ConnectorStatus>): ConnectorStatus {
  return {
    connectionId: "c",
    provider: "simplefin",
    sector: "finance",
    status: "active",
    last_synced_at: null,
    last_error: null,
    last_error_at: null,
    policy_mode: "poll",
    next_sync_at: null,
    scopes: [],
    credential: { status: "active", expires_at: null },
    credentialId: "cred_fixture",
    webhook_secret_set_at: null,
    sync_window_days: null,
    sync_interval_sec: null,
    min_interval_sec: null,
    default_interval_sec: null,
    cached_count: 0,
    ...over,
  };
}

function row(over: Partial<AuditRow>): AuditRow {
  return {
    id: "a1",
    agent_id: "myclaw",
    tool: "query",
    sector: "mail",
    decision: "allow",
    deny_reason: null,
    args: null,
    result_count: null,
    outcome: "ok",
    request_id: "req_1",
    created_at: "2026-07-23T14:22:06.000Z",
    ...over,
  };
}

describe("#78 — decisionState is THREE states, errored ≠ allowed", () => {
  it("a denied call is denied", () => {
    expect(decisionState(row({ decision: "deny", deny_reason: "sector not granted" }))).toBe("denied");
  });

  it("an ALLOWED call whose outcome is error is 'errored', NOT admitted (the whole finding)", () => {
    expect(decisionState(row({ decision: "allow", outcome: "error" }))).toBe("errored");
  });

  it("an allowed call that succeeded is admitted", () => {
    expect(decisionState(row({ decision: "allow", outcome: "ok" }))).toBe("admitted");
    // outcome null (a read that didn't report) is still an admission, not an error.
    expect(decisionState(row({ decision: "allow", outcome: null }))).toBe("admitted");
  });

  it("deny wins even if an outcome happens to be error (denied never got to run)", () => {
    expect(decisionState(row({ decision: "deny", outcome: "error" }))).toBe("denied");
  });
});

describe("#61 — the decision FILTER offers only the served allow/deny (no outcome filter exists)", () => {
  it("the toggle has exactly All · Admitted · Denied — no 'Errored' segment (unbackable)", () => {
    expect(DECISION_FILTERS.map((f) => f.value)).toEqual(["all", "allow", "deny"]);
  });

  it("maps to the served AuditFilters.decision (undefined for All)", () => {
    expect(decisionFilterParam("all")).toBeUndefined();
    expect(decisionFilterParam("allow")).toBe("allow");
    expect(decisionFilterParam("deny")).toBe("deny");
  });
});

// ── #61 part 2 — the reach of a page is a SERVED fact, never counted off the rows ────────────────
//
// This replaces the limit ladder (100 → 250 → 500 → 1,000 → "older cannot be reached from here"). The
// ladder's premise died when the route started minting a keyset cursor: `AUDIT_LIMIT_MAX` now caps ONE
// PAGE and bounds nothing about what is reachable, so raising the limit is no longer how you see older
// entries and there is nothing left to say "unreachable" about.
//
// Every cell below is one of the three traps, each of which this repo has paid for once.

describe("#61 — `hasMore: undefined` is NOT `false` (the trap that would misreport an audit trail)", () => {
  it("no has-more header resolves to 'unknown', never to an end", () => {
    // A gateway older than paging sends neither header. Reporting `end` would tell a person they had
    // reached the end of their own accountability record when NOBODY knows that. The `.not` cell is
    // the one that bites: collapsing undefined into false is a one-character mutation
    // (`page.hasMore === undefined` → `!page.hasMore`) and it typechecks.
    const reach = ledgerReach({ hasMore: undefined, nextCursor: null });
    expect(reach.kind).toBe("unknown");
    expect(reach.kind).not.toBe("end");
    expect(reach).toEqual({ kind: "unknown", reason: LEDGER_NO_PAGING_REASON });
  });

  it("the two are DIFFERENT answers from the same function", () => {
    expect(ledgerReach({ hasMore: undefined, nextCursor: null }).kind).not.toBe(
      ledgerReach({ hasMore: false, nextCursor: null }).kind,
    );
  });

  it("a stray cursor without has-more is still 'unknown' — an uninterpretable marker is not a page", () => {
    // The client already refuses to surface this pairing (`nextCursor` is null unless has-more is
    // true), so this is belt: nothing downstream may resurrect it into a walkable page.
    expect(ledgerReach({ hasMore: undefined, nextCursor: "2026-07-26T10:00:00.123456Z|9" }).kind).toBe(
      "unknown",
    );
  });

  it("the reason is written for the person and says what it does NOT mean", () => {
    // #106: "the published read schema is on the bearer-gated agent mirror" is the anti-pattern. No
    // header name, no route, no version talk — and, load-bearing, it refuses the end-of-history reading
    // out loud ("does not say if any exist") rather than leaving the reader to assume it.
    // MUTATION: "Older entries can’t be loaded here." alone, or "There are no older entries." → RED.
    expect(LEDGER_NO_PAGING_REASON).toMatch(/does not say if any exist/i);
    expect(LEDGER_NO_PAGING_REASON).not.toMatch(/\bno older entries\b|\bthe end\b/i);
    expect(LEDGER_NO_PAGING_REASON).not.toMatch(/x-postern|header|\/api\/|cursor|keyset|gateway/i);
  });
});

describe("#61 — an exactly-full FINAL page is an END, because the header says so", () => {
  it("`hasMore: false` is end-of-history whatever the row count was", () => {
    // The route answers from a limit+1 PROBE row — `src/core/query.ts`'s rule that `count === limit` is
    // the wrong signal. `ledgerReach` is not even GIVEN the rows, so the wrong signal is unreachable
    // from here: a page that happens to end on the boundary is the last page, and offering a Load more
    // would return nothing, forever.
    expect(ledgerReach({ hasMore: false, nextCursor: null })).toEqual({ kind: "end" });
  });

  it("and a cursor sent alongside `false` does not reopen the walk", () => {
    expect(ledgerReach({ hasMore: false, nextCursor: "2026-07-26T10:00:00.123456Z|9" }).kind).toBe(
      "end",
    );
  });
});

describe("#61 — a walkable page carries the SERVER's cursor, verbatim", () => {
  it("has-more true + a cursor is 'more', and the cursor is passed through untouched", () => {
    // The microseconds are the whole point: `created_at` on the wire is millisecond-precision, so a
    // cursor rebuilt from a row lands up to 999µs off and silently drops every row inside that window
    // — and the audit writer batch-inserts, so those neighbours are routine. Note the µs digits: no
    // client-side reconstruction could produce this string.
    const CURSOR = "2026-07-26T10:00:00.123456Z|9012";
    expect(ledgerReach({ hasMore: true, nextCursor: CURSOR })).toEqual({
      kind: "more",
      cursor: CURSOR,
    });
  });

  it("has-more true with NO cursor is 'unknown' with its own reason — not a dead Load more", () => {
    // A different fact from "the gate said nothing": here the gate HAS said older entries exist. It
    // must not be reported as an end, and it must not offer a button with nowhere to go.
    const reach = ledgerReach({ hasMore: true, nextCursor: null });
    expect(reach).toEqual({ kind: "unknown", reason: LEDGER_NO_CURSOR_REASON });
    expect(LEDGER_NO_CURSOR_REASON).not.toBe(LEDGER_NO_PAGING_REASON);
  });

  it("one page is the SERVER's own default — the Console invents no page size", () => {
    expect(LEDGER_PAGE_SIZE).toBe(AUDIT_LIMIT_DEFAULT);
    // …and it is a page, not a ceiling on history: the walk is what reaches past it.
    expect(LEDGER_PAGE_SIZE).toBeLessThanOrEqual(AUDIT_LIMIT_MAX);
  });
});

describe("#61 part 1 — the sector filter offers the contract, and admits what it leaves out", () => {
  it("'All sectors' plus the six REGISTRY sectors, empty value = no filter", () => {
    // The vocabulary is the compile-time contract (there is no distinct-sectors route), same posture
    // as AUDIT_TOOLS. The empty first value is what the page drops from `AuditFilters`.
    expect(SECTOR_FILTERS[0]).toEqual({ value: "", label: "All sectors" });
    expect(SECTOR_FILTERS.slice(1).map((o) => o.value)).toEqual([...SECTORS]);
    expect(SECTOR_FILTERS.map((o) => o.label)).toContain("Finance");
  });

  it("choosing a sector says that the gate-wide calls fall out of the view", () => {
    // The route matches `sector = $n` and SQL equality never matches NULL, so `describe_context`,
    // `get_schema` and a refused handshake silently leave a sector-filtered ledger. True, and not
    // guessable from the control — so the one oversight surface says it rather than implying it is
    // showing everything.
    const note = sectorFilterCaveat("finance");
    expect(note).toMatch(/calls outside any sector/i);
    expect(note).toMatch(/still recorded/i);
  });

  it("…and stays silent when no sector is chosen", () => {
    expect(sectorFilterCaveat("")).toBeNull();
  });
});

describe("since presets resolve to a served floor only (no range/before)", () => {
  it("'any' is no floor; a preset is now minus its window", () => {
    const now = new Date("2026-07-23T00:00:00.000Z");
    expect(sinceParam("any", now)).toBeUndefined();
    expect(sinceParam("24h", now)).toBe("2026-07-22T00:00:00.000Z");
    expect(sinceParam("7d", now)).toBe("2026-07-16T00:00:00.000Z");
  });
});

describe("args rendering", () => {
  it("compact for the row, indented for the drill; null → em dash", () => {
    expect(formatArgs(null)).toBe("—");
    expect(prettyArgs(null)).toBe("—");
    expect(formatArgs({ folder: "INBOX", limit: 50 })).toBe('{"folder":"INBOX","limit":50}');
    expect(prettyArgs({ a: 1 })).toBe('{\n  "a": 1\n}');
  });

  // #106 §4 — a Console export's ledger row came back as `{ sector: null }`: a key with nothing in it,
  // beside a Sector column that already said the same thing correctly with an em-dash.
  describe("argsWithValues — the keys that carry a value (#106 §4)", () => {
    it("drops null and undefined keys and keeps the rest", () => {
      expect(argsWithValues({ sector: null, limit: 50 })).toEqual({ limit: 50 });
      expect(argsWithValues({ a: undefined, b: "x" })).toEqual({ b: "x" });
      // A value that is merely FALSY is a value: `0`, `false` and `""` are answers.
      expect(argsWithValues({ limit: 0, all: false, q: "" })).toEqual({ limit: 0, all: false, q: "" });
    });

    it("an object that reduces to nothing is nothing, and so is nothing", () => {
      expect(argsWithValues({ sector: null })).toBeNull();
      expect(argsWithValues({})).toBeNull();
      expect(argsWithValues(null)).toBeNull();
      expect(argsWithValues(undefined)).toBeNull();
    });

    it("a string, an array or a scalar passes through — there is no key to be empty", () => {
      expect(argsWithValues("redacted")).toBe("redacted");
      expect(argsWithValues([1, null])).toEqual([1, null]);
      expect(argsWithValues(7)).toBe(7);
    });

    it("the ledger CELL prints the em-dash the table already uses; the EXPORT keeps the record", () => {
      // The cell: the reader sees the column's own absence mark, not `{"sector":null}`.
      expect(argsCell({ sector: null })).toBe("—");
      expect(argsCell({ sector: null, tool: "query" })).toBe('{"tool":"query"}');
      expect(argsCell(null)).toBe("—");
      expect(formatArgs({ sector: null })).toBe('{"sector":null}');
      // The archive keeps every key the gate recorded, empty ones included — a CSV of the audit trail
      // is evidence, and the screen's readability is not a reason to edit it. Asserted THROUGH
      // `auditRowsToCsv`, because that is the path a mutation would take: pointing `exportCell` at
      // `argsCell` leaves every assertion above green and only this one RED (verified by running it).
      const csv = auditRowsToCsv([row({ agent_id: null, tool: "export", sector: null, args: { sector: null } })]);
      expect(csv).toContain('"{""sector"":null}"');
    });
  });

  // Mutation: leave get_changes out of the list (its audit rows can then not be filtered).
  it("the tool vocabulary is the eight core primitives and the five Events methods", () => {
    expect(AUDIT_TOOLS).toContain("query");
    expect(AUDIT_TOOLS).toContain("invoke_action");
    expect(AUDIT_TOOLS).toContain("fetch_live");
    expect(AUDIT_TOOLS).toContain("get_changes");
    // The Events methods an agent calls to be woken, and the gate's record of each call it made out.
    for (const t of ["events_poll", "events_stream", "events_subscribe", "events_unsubscribe", "events_deliver"]) expect(AUDIT_TOOLS).toContain(t);
    expect(AUDIT_TOOLS.length).toBe(13);
  });

  // Mutation: leave one events_* name out of AUDIT_TOOLS, or add an events_* name to the server's audit
  // vocabulary without adding it here. Read off the server's own declaration, so a new audited method that
  // the filter cannot reach is a failure here, not rows nobody can find.
  it("offers every events_* method the server audits (src/audit/index.ts)", () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../../../src/audit/index.ts"), "utf8");
    const union = /export type AuditTool =([\s\S]*?);/.exec(src);
    expect(union).not.toBeNull();
    const events = [...union![1].matchAll(/"(events_[a-z_]+)"/g)].map((m) => m[1]);
    expect(events.length).toBeGreaterThanOrEqual(5); // the scan found the union, not nothing
    for (const e of events) expect(AUDIT_TOOLS, e).toContain(e);
  });
});

// ── #78 (third sub-finding) — the filtered-view export ────────────────────────────────────────────
//
// The ledger had no export at all: the page carried exactly two controls, the decision chips and Load
// more. `coverage.md` claimed this sub-finding shipped for weeks. These tests assert the CONTENT of
// the file, never that "a download happened" — a cell that only proves a Blob was handed to the
// browser cannot fail for the defect it exists to catch.

describe("#78 — the ledger export is a CSV of exactly the rows it is given", () => {
  const lines = (csv: string) => csv.split("\r\n");

  it("the header is the audit row's own wire field names", () => {
    // Wire names, not display headers: the person opening this file is correlating `request_id` and
    // `created_at` against a log. A rename layer between export and API is a drift surface.
    expect(lines(auditRowsToCsv([]))[0]).toBe(
      '"created_at","agent_id","tool","sector","decision","deny_reason","outcome","result_count","request_id","args","id"',
    );
    expect(LEDGER_EXPORT_COLUMNS).toContain("request_id");
    expect(LEDGER_EXPORT_COLUMNS).toContain("deny_reason");
  });

  it("one row lands in its own columns, `created_at` verbatim and `args` as compact JSON in one cell", () => {
    const csv = auditRowsToCsv([
      row({
        id: "a1",
        agent_id: "myclaw",
        tool: "query",
        sector: "mail",
        decision: "allow",
        outcome: "ok",
        result_count: 12,
        request_id: "req_1",
        args: { folder: "INBOX", limit: 50 },
        created_at: "2026-07-23T14:22:06.000Z",
      }),
    ]);
    // `created_at` is the ISO instant the gate recorded — an archived artefact carries the
    // unambiguous original, not the table's local reading clock.
    expect(lines(csv)[1]).toBe(
      '"2026-07-23T14:22:06.000Z","myclaw","query","mail","allow","","ok","12","req_1","{""folder"":""INBOX"",""limit"":50}","a1"',
    );
  });

  it("the file holds ONLY the rows handed to it — the finding, at the seam", () => {
    // #74's complaint was "Export dumps everything". This function is where that would come back.
    const csv = auditRowsToCsv([row({ request_id: "req_in", id: "in" })]);
    expect(csv).toContain("req_in");
    expect(csv).not.toContain("req_out");
    expect(lines(csv).filter((l) => l.length > 0)).toHaveLength(2); // header + one entry
  });

  it("nulls are empty cells, never the em dash the table draws", () => {
    // "—" is a rendering for a human reading a column. In a data file it is a value that isn't there.
    const csv = auditRowsToCsv([
      row({ agent_id: null, sector: null, deny_reason: null, outcome: null, result_count: null, request_id: null, args: null }),
    ]);
    expect(csv).not.toContain("—");
    expect(lines(csv)[1]).toBe('"2026-07-23T14:22:06.000Z","","query","","allow","","","","","","a1"');
  });

  it("rows are CRLF-delimited and the file ends with a newline (RFC 4180)", () => {
    const csv = auditRowsToCsv([row({}), row({ id: "a2" })]);
    expect(csv.endsWith("\r\n")).toBe(true);
    expect(lines(csv)).toHaveLength(4); // header + 2 entries + the trailing empty
    expect(csv).not.toMatch(/[^\r]\n/); // no bare LF anywhere
  });

  it("a comma, a quote and a newline inside a value cannot break the row apart", () => {
    const csv = auditRowsToCsv([row({ deny_reason: 'mail, not granted — "yet"\nline two' })]);
    // The quote is doubled and the whole field stays inside one quoted cell.
    expect(csv).toContain('"mail, not granted — ""yet""\nline two"');
    // …and the header + one logical row is still all there is.
    expect(csv.split('"2026-07-23')).toHaveLength(2);
  });

  it("a formula-leading value is neutralised — an audit export must not EXECUTE in a spreadsheet", () => {
    // `args` is agent-authored. An agent that writes `=IMPORTRANGE(...)` into a query param would
    // otherwise have it run in the reviewer's spreadsheet the instant they open the trail, turning
    // the oversight surface into an exfiltration path. Quoting alone does NOT prevent this.
    const csv = auditRowsToCsv([row({ args: '=IMPORTRANGE("evil","A1")', deny_reason: "@SUM(A1)" })]);
    expect(csv).toContain('"\'=IMPORTRANGE(""evil"",""A1"")"');
    expect(csv).toContain('"\'@SUM(A1)"');
    // Every one of the leads a spreadsheet acts on, and the tab/CR pair that smuggle them in.
    for (const lead of ["=1+1", "+1+1", "-1+1", "@x", "\tx", "\rx"]) {
      expect(auditRowsToCsv([row({ deny_reason: lead })])).toContain(`"'${lead}"`);
    }
  });

  it("…but a plain number stays a number", () => {
    // Over-eager neutralising would turn every negative figure into text. `result_count` is the
    // column a reviewer sums.
    const csv = auditRowsToCsv([row({ result_count: -50, deny_reason: "-50" })]);
    expect(csv).toContain('"-50"');
    expect(csv).not.toContain("'-50");
  });
});

// The note now derives from the SERVED reach, not from `rows.length === limit`. Two consequences are
// asserted below and both were wrong before: an exactly-full FINAL page used to say "load more first"
// with nothing more to load, and a 1,000-row page used to print a flat dead end that the keyset cursor
// has since made false.
describe("#78/#61 — the export note derives from the served reach and promises nothing else", () => {
  it("reach 'end' is the STRONGEST honest claim — the caveat shrinks to the truth", () => {
    // This is the shrink the pager earns: the walk has been served an end, so the file really is every
    // matching entry. "as of now" stays, because the audit writer is async by invariant and a call in
    // flight is legitimately not in the file yet.
    const note = ledgerExportNote({ reach: "end" });
    expect(note).toContain("every match");
    expect(note).toContain("as of now");
    // The retired dead-end sentence must not come back: older entries CAN be reached now.
    expect(note).not.toMatch(/cannot be reached/);
    expect(note).not.toContain("Load more");
  });

  it("reach 'more' points at the pager and claims nothing beyond what is loaded", () => {
    const note = ledgerExportNote({ reach: "more" });
    expect(note).toContain("this view");
    expect(note).toContain("Load more");
    // It must NOT claim the filters' whole match — older matching rows exist and are not in the file.
    expect(note).not.toContain("every match");
  });

  it("reach 'unknown' claims NEITHER completeness nor more — the gate did not say", () => {
    // The `undefined` half of the trap, at the export seam: a file that claimed to be "every match"
    // here would be an audit artefact asserting something no one knows. The reason line above the
    // note already says the gate did not tell.
    const note = ledgerExportNote({ reach: "unknown" });
    expect(note).toContain("this view");
    expect(note).not.toContain("every match");
    expect(note).not.toContain("Load more");
  });

  it("the note never repeats the count: the count line beside the button says it", () => {
    // MUTATION: put "{n} entries" back into any branch → RED (cut list 4.5: said once per screen).
    for (const reach of ["end", "more", "unknown"] as const) {
      expect(ledgerExportNote({ reach }), reach).not.toMatch(/\d/);
    }
  });
});

describe("#78 — the export filename mirrors the bundle download's convention", () => {
  it("postern-ledger-<date>.csv, beside postern-export-<date>.json", () => {
    expect(ledgerExportFilename(new Date("2026-07-26T21:04:00.000Z"))).toBe(
      "postern-ledger-2026-07-26.csv",
    );
  });
});

// The wire's `confirm` is the token the SERVER checks (src/rest/erase-routes.ts): the connection id, the
// sector, or ERASE-ALL. It used to be the word the person types, which the server refused with a 400, so no
// erase from the Console ever ran (after-an-erase-a-bank-is-told-truly.design.md).
// MUTATION: send `confirm: ERASE_TOKEN` again → every cell below goes RED.
describe("#74 — erase scope → body carries the server's own token, and only the scope's own target", () => {
  it("connection scope sends connectionId (never sector), and echoes it as the token", () => {
    const b = eraseBodyFrom("connection", { connectionId: "conn_1", sector: "mail" });
    expect(b).toEqual({ scope: "connection", confirm: "conn_1", connectionId: "conn_1" });
    expect(b.sector).toBeUndefined();
  });

  it("sector scope sends sector (never connectionId), and echoes it as the token", () => {
    const b = eraseBodyFrom("sector", { connectionId: "conn_1", sector: "finance" });
    expect(b).toEqual({ scope: "sector", confirm: "finance", sector: "finance" });
  });

  it("all scope sends neither target, and the server's ERASE-ALL", () => {
    expect(eraseBodyFrom("all", {})).toEqual({ scope: "all", confirm: "ERASE-ALL" });
  });

  it("the typed guard is the literal ERASE, and it never rides the wire", () => {
    expect(ERASE_TOKEN).toBe("ERASE");
    for (const b of [eraseBodyFrom("all", {}), eraseBodyFrom("sector", { sector: "mail" }), eraseBodyFrom("connection", { connectionId: "c" })]) {
      expect(b.confirm).not.toBe(ERASE_TOKEN);
    }
  });
});

// After the act, the answer says what Plaid did, bank by bank (after-an-erase-a-bank-is-told-truly.md, 6).
describe("the erase result: each bank is told whether Plaid unlinked it", () => {
  const ok = { connectionId: "11111111-aaaa-4bbb-8ccc-000000000001", institution: "Example Bank", unlinked: true };
  const not = { connectionId: "22222222-aaaa-4bbb-8ccc-000000000002", institution: null, unlinked: false };

  // MUTATION: bankOutcomeLine says "unlinked" whatever the answer → RED.
  it("unlinked only when the server says Plaid confirmed; otherwise it says Plaid did not confirm", () => {
    expect(bankOutcomeLine(ok)).toBe("Example Bank: unlinked at Plaid.");
    expect(bankOutcomeLine(not)).toBe("Plaid bank · 22222222: Plaid did not confirm the unlink.");
    expect(bankOutcomeLine(not)).not.toMatch(/\bunlinked\b/);
  });

  it("the rows count, and the warning under a bank still linked, say what is true either way", () => {
    expect(erasedLine(1)).toBe("Erased. 1 cached row is gone.");
    expect(erasedLine(1204)).toBe("Erased. 1,204 cached rows are gone.");
    expect(ERASE_STILL_LINKED).toMatch(/may still be linked/);
    expect(ERASE_STILL_LINKED).toMatch(/fills again at its next sync/);
  });

  it("no sentence of the result runs past 14 words", () => {
    for (const t of [erasedLine(12), bankOutcomeLine(ok), bankOutcomeLine(not), ERASE_STILL_LINKED, ERASE_STILL_LINKED_PAUSED, ERASE_FINISH_LATER]) {
      for (const sentence of t.split(/(?<=\.)\s+/)) expect(sentence.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(14);
    }
  });
});

describe("#74 — a scope is not ready until its target is chosen", () => {
  it("connection/sector need a target; all is always ready", () => {
    expect(eraseTargetReady("connection", {})).toBe(false);
    expect(eraseTargetReady("connection", { connectionId: "c" })).toBe(true);
    expect(eraseTargetReady("sector", {})).toBe(false);
    expect(eraseTargetReady("sector", { sector: "mail" })).toBe(true);
    expect(eraseTargetReady("all", {})).toBe(true);
  });
});

// ── Erase: what it says about connections, banks and pushed data ──────────────────────────────────
//
// False statement 13 (a-console-that-says-less): the blast lines said a Plaid bank "stays connected"
// and "a re-sync repopulates it", but `src/core/erase.ts` asks Plaid to remove every Plaid Item in
// scope (the bank, the finance sector, everything), and a removed Item needs a NEW link. The removal is
// best-effort and unchecked, so the copy may say what Postern ASKS and how to tell it did not happen,
// never that the bank is gone. The same promise was false for a device-pushed source (Apple Health):
// Postern cannot pull it back. And (fix round F1) it was false for a REMOVED connection, whose revoke
// nulled the secrets, so nothing syncs it and Plaid is never asked; and for a push stream (Home
// Assistant), which has no sync and reads its source again over the stream.
const plaidBank = conn({ connectionId: "c-plaid", provider: "plaid", sector: "finance" });
const simplefin = conn({ connectionId: "c-sfin", provider: "simplefin", sector: "finance" });
const health = conn({ connectionId: "c-ah", provider: "apple_health", sector: "health", push_kind: "webhook" });
const mail = conn({ connectionId: "c-mail", provider: "gmail", sector: "mail" });
const home = conn({ connectionId: "c-ha", provider: "home_assistant", sector: "home", policy_mode: "push", push_kind: "stream" });
const goneBank = conn({ connectionId: "c-plaid-gone", provider: "plaid", sector: "finance", status: "revoked" });
const goneMail = conn({ connectionId: "c-mail-gone", provider: "gmail", sector: "mail", status: "revoked" });
const ALL = [plaidBank, simplefin, health, mail];

/** A reach with only the named kinds on. */
const reach = (...on: (keyof EraseReach)[]): EraseReach => ({
  plaid: on.includes("plaid"),
  pushed: on.includes("pushed"),
  stream: on.includes("stream"),
  removed: on.includes("removed"),
  polled: on.includes("polled"),
});

/** Sentences of a text, split the way the measuring rule splits them. */
const sentencesOf = (t: string) => t.split(/(?<=[.!?])\s+/).filter(Boolean);
const wordsOf = (t: string) => t.split(/\s+/).filter((w) => /[\p{L}\p{N}{}]/u.test(w)).length;

describe("eraseReach — which kinds of connection the chosen scope reaches", () => {
  it("one connection: a Plaid bank, a pushed source, a stream, a removed one, or a polled one", () => {
    expect(eraseReach("connection", { connectionId: "c-plaid" }, ALL)).toEqual(reach("plaid"));
    expect(eraseReach("connection", { connectionId: "c-sfin" }, ALL)).toEqual(reach("polled"));
    expect(eraseReach("connection", { connectionId: "c-ah" }, ALL)).toEqual(reach("pushed"));
    expect(eraseReach("connection", { connectionId: "c-ha" }, [home])).toEqual(reach("stream"));
  });

  // MUTATION: drop the `isRemoved` line from `kindOf` → RED: a revoked bank reads as a live one, and
  // the page then says Postern asks Plaid, which it cannot (the revoke nulled the token).
  it("a revoked connection is removed, whatever its provider: never a Plaid bank, never polled", () => {
    expect(eraseReach("connection", { connectionId: "c-plaid-gone" }, [goneBank])).toEqual(reach("removed"));
    expect(eraseReach("connection", { connectionId: "c-mail-gone" }, [goneMail])).toEqual(reach("removed"));
    // Finance or everything, with only a revoked bank left: no Plaid sentence, a removed one.
    expect(eraseReach("sector", { sector: "finance" }, [goneBank, simplefin])).toEqual(reach("removed", "polled"));
    expect(eraseReach("all", {}, [goneBank, mail])).toEqual(reach("removed", "polled"));
  });

  // MUTATION: drop the `finance` test in the sector branch → RED on the mail line. The server stops
  // Plaid Items on a sector erase only for finance; telling a mail erase it unlinks banks is false.
  it("a sector reaches Plaid only when it is finance and a live Plaid bank exists", () => {
    expect(eraseReach("sector", { sector: "finance" }, ALL).plaid).toBe(true);
    expect(eraseReach("sector", { sector: "finance" }, [simplefin]).plaid).toBe(false);
    expect(eraseReach("sector", { sector: "mail" }, ALL).plaid).toBe(false);
    expect(eraseReach("sector", { sector: "health" }, ALL).pushed).toBe(true);
    expect(eraseReach("sector", { sector: "mail" }, ALL).pushed).toBe(false);
    expect(eraseReach("sector", { sector: "home" }, [...ALL, home])).toEqual(reach("stream"));
  });

  it("everything reaches whatever the list holds", () => {
    expect(eraseReach("all", {}, ALL)).toEqual(reach("plaid", "pushed", "polled"));
    expect(eraseReach("all", {}, [mail, simplefin])).toEqual(reach("polled"));
  });

  // MUTATION: resolve an unknown list to no reach → RED. Leaving the Plaid sentence out when the page
  // cannot see the banks is the false direction; adding it is vacuous at worst.
  it("with the list not in hand, a flag is on wherever the server could act", () => {
    expect(eraseReach("all", {}, undefined)).toEqual(reach("plaid", "pushed", "stream", "removed", "polled"));
    expect(eraseReach("sector", { sector: "finance" }, undefined).plaid).toBe(true);
    expect(eraseReach("sector", { sector: "mail" }, undefined)).toEqual(reach("pushed", "stream", "removed", "polled"));
  });

  // MUTATION: return the old "no reach" for a connection id the list does not hold → RED. The server
  // could still act on it (it may be a Plaid bank), so the page must not promise a refill.
  it("a connection the list does not hold fails to the cautious side", () => {
    const r = eraseReach("connection", { connectionId: "c-not-listed" }, ALL);
    expect(r).toEqual(reach("plaid", "pushed", "stream", "removed", "polled"));
    expect(eraseReach("connection", { connectionId: "c-plaid" }, undefined)).toEqual(r);
  });
});

describe("erase consequence copy states the real blast radius and that erase ≠ disconnect", () => {
  // MUTATION: restore "This erases every sector and every connection." → RED.
  it("everything: the title names rows, never a disconnect of every source", () => {
    const c = eraseConsequence("all", {}, reach("polled"));
    expect(c.verb).toBe("Erase everything");
    expect(c.title).toMatch(/cached rows/);
    expect(c.title).not.toMatch(/connection/i);
    expect(c.blast).toContain("Connections, agent keys and the gate’s identity stay.");
    expect(c.blast).toContain(ERASE_NO_UNDO);
  });

  // MUTATION: give a Plaid bank the ordinary middle sentence ("It stays connected, and its next sync
  // reads the source again.") → RED. That is false statement 13 itself.
  it("a Plaid bank is never told it stays connected or that a sync reads it again", () => {
    const c = eraseConsequence("connection", { connectionLabel: "Plaid — Finance · c-plaid" }, reach("plaid"));
    expect(c.blast).toContain(ERASE_PLAID_ONE);
    expect(c.blast).not.toMatch(/stays connected|reads the source again/);
    // …and the ordinary connection keeps exactly that promise, which is true for it.
    const plain = eraseConsequence("connection", { connectionLabel: "Simplefin" }, reach("polled"));
    expect(plain.blast).toMatch(/stays connected, and its next sync reads the source again/);
    expect(plain.blast).not.toMatch(/Plaid/);
  });

  // MUTATION: map the `removed` kind to the polled line, or to ERASE_PLAID_ONE, in `eraseConsequence`
  // → RED. A revoked connection never syncs again, and its bank is never asked at Plaid.
  it("a removed connection is told nothing reads it again: no sync, no Plaid, no 'stays connected'", () => {
    for (const label of ["Gmail — Mail", "Plaid — Finance"]) {
      const c = eraseConsequence("connection", { connectionLabel: label }, reach("removed"));
      expect(c.blast).toContain(ERASE_REMOVED_ONE);
      expect(c.blast).not.toMatch(/next sync|asks Plaid|unlink|stays connected|pushes arrive/);
    }
  });

  // MUTATION: map the `stream` kind to the polled line → RED. A push stream has no sync.
  it("a push stream is told it is read again over its stream, never at a sync", () => {
    const c = eraseConsequence("connection", { connectionLabel: "Home Assistant — Home" }, reach("stream"));
    expect(c.blast).toContain(ERASE_STREAM_ONE);
    expect(c.blast).not.toMatch(/sync/);
    const s = eraseConsequence("sector", { sectorLabel: "Home" }, reach("stream"));
    expect(s.blast).toContain(ERASE_STREAM_ALL);
    expect(s.blast).not.toMatch(/sync/);
  });

  // MUTATION: give an unseen connection (every flag on) the Plaid line, or the polled line → RED.
  it("a connection the page cannot see gets only what is true of any connection", () => {
    const c = eraseConsequence("connection", {}, eraseReach("connection", { connectionId: "x" }, ALL));
    expect(c.blast).toContain(ERASE_UNSEEN_ONE);
    expect(c.blast).not.toMatch(/stays connected|next sync|asks Plaid/);
  });

  // MUTATION: drop `reach.plaid && ERASE_PLAID_ALL` from the kinds → RED.
  it("finance and everything say Postern asks Plaid to unlink every bank, and the rest read again", () => {
    for (const c of [
      eraseConsequence("sector", { sectorLabel: "Finance" }, reach("plaid", "polled")),
      eraseConsequence("all", {}, reach("plaid", "polled")),
    ]) {
      expect(c.blast).toContain(ERASE_PLAID_ALL);
      expect(c.blast).toMatch(/The rest read their source again/);
    }
    // A sector with no Plaid bank says nothing about Plaid.
    expect(eraseConsequence("sector", { sectorLabel: "Mail" }, reach("polled")).blast).not.toMatch(/Plaid/);
  });

  // MUTATION: drop `reach.removed && ERASE_REMOVED_ALL`, or say the "next sync" line without
  // `reach.polled` → RED. With only removed connections left, no sync will run.
  it("a wide scope names removed connections, and says 'next sync' only when a polled one is there", () => {
    for (const c of [
      eraseConsequence("all", {}, reach("removed")),
      eraseConsequence("sector", { sectorLabel: "Finance" }, reach("removed")),
    ]) {
      expect(c.blast).toContain(ERASE_REMOVED_ALL);
      expect(c.blast).not.toMatch(/sync|Plaid/);
    }
    const mixed = eraseConsequence("all", {}, reach("removed", "polled"));
    expect(mixed.blast).toContain(ERASE_REMOVED_ALL);
    expect(mixed.blast).toMatch(/The rest read their source again at their next sync\./);
  });

  // Before the act nothing is known of Plaid's answer. So no sentence may state the removal as done; each
  // says what Postern asks, what follows IF it happened, and how to tell. The result says what happened.
  // MUTATION: "Plaid unlinks this bank." or "Plaid banks are unlinked at Plaid." → RED.
  it("the Plaid sentences are true whether or not Plaid confirmed", () => {
    for (const t of [ERASE_PLAID_ONE, ERASE_PLAID_ALL]) {
      expect(t).toMatch(/asks Plaid/);
      expect(t).not.toMatch(/\b(is|are) unlinked\b|\bPlaid unlinks\b|\bremoves\b|\bis gone\b/);
      expect(t).toMatch(/still syncs/);
      expect(t).toMatch(/Add a source/);
    }
  });

  // MUTATION: give a pushed source the ordinary "reads the source again" → RED (truth 14: Apple Health
  // data cannot be re-synced).
  it("a device-pushed source is never promised a refill", () => {
    const one = eraseConsequence("connection", { connectionLabel: "Apple Health" }, reach("pushed"));
    expect(one.blast).toContain(ERASE_PUSHED_ONE);
    expect(one.blast).not.toMatch(/reads the source again/);
    const sector = eraseConsequence("sector", { sectorLabel: "Health" }, reach("pushed"));
    expect(sector.blast).toContain(ERASE_PUSHED_ALL);
    expect(sector.blast).not.toMatch(/their next sync reads each source again/);
  });

  it("every variant says 'no undo' once, and no sentence runs past 14 words", () => {
    const kinds: (keyof EraseReach)[] = ["plaid", "pushed", "stream", "removed", "polled"];
    const variants = [];
    for (let mask = 0; mask < 1 << kinds.length; mask++) {
      const r = reach(...kinds.filter((_, i) => mask & (1 << i)));
      variants.push(eraseConsequence("all", {}, r));
      variants.push(eraseConsequence("sector", { sectorLabel: "Finance" }, r));
      variants.push(eraseConsequence("connection", { connectionLabel: "Chase" }, r));
    }
    for (const v of variants) {
      expect(v.blast.split(ERASE_NO_UNDO)).toHaveLength(2);
      for (const sentence of [...sentencesOf(v.title), ...sentencesOf(v.blast)]) {
        expect(wordsOf(sentence), sentence).toBeLessThanOrEqual(14);
      }
    }
    expect(eraseConsequence("sector", { sectorLabel: "Finance" }).title).toContain("Finance");
  });
});

describe("provider kind lines are provider-model facts (Plaid carries the served env)", () => {
  it("fixed lines for the OAuth providers; Plaid folds in env", () => {
    expect(providerKindLine("microsoft")).toBe("public client · PKCE · no secret");
    expect(providerKindLine("google")).toBe("confidential · client id + secret");
    expect(providerKindLine("whoop")).toBe("confidential · offline scope");
    expect(providerKindLine("plaid", "sandbox")).toBe("sandbox · client id + secret");
    expect(providerKindLine("plaid")).toBe("production · client id + secret");
  });
});

// ── #100 item 9 — the ledger's Time column had no date ─────────────────────────
//
// The column rendered the clock only, so on a trail spanning more than one day a row's date was
// recoverable only from the drill — on the one surface you read to find out WHEN something came
// through the gate. Both halves must come from ONE Date and use LOCAL getters: the inspector's
// `formatStamp` renders UTC, and a UTC calendar day beside a local clock in one cell is a real,
// silent, off-by-one-day bug for every user west of UTC.

describe("ledgerStamp — a local calendar day beside the clock (#100 item 9)", () => {
  // The pin above is load-bearing, so prove it took effect rather than trusting it. If a future
  // runner ignores process.env.TZ, this fails LOUDLY here instead of silently making every
  // local-vs-UTC assertion below unfalsifiable — which is the exact failure being fixed.
  beforeAll(() => {
    const probe = new Date(2026, 6, 23, 23, 59, 0);
    expect(probe.getTimezoneOffset()).not.toBe(0);
    // Local and UTC must actually DISAGREE on the calendar day for these assertions to catch anything.
    expect(probe.getDate()).not.toBe(probe.getUTCDate());
  });

  it("a ledger stamp carries the local calendar day, not just the clock", () => {
    // Built from the LOCAL Date constructor, in a deliberately non-UTC zone (see the pin at the top of
    // this file): 23:59 local on 07-23 is 06:59 UTC on 07-24, so a UTC-getter implementation renders
    // "07-24" here and the assertion bites.
    expect(ledgerStamp(new Date(2026, 6, 23, 23, 59, 0).toISOString()).date).toBe("07-23");
    expect(ledgerStamp(new Date(2026, 6, 24, 0, 1, 0).toISOString()).date).toBe("07-24");
    // A single-digit month and day are zero-padded, so the column stays a fixed width.
    expect(ledgerStamp(new Date(2026, 0, 5, 12, 0, 0).toISOString()).date).toBe("01-05");
  });

  it("two entries minutes apart share a day; entries a day apart do not", () => {
    const a = new Date(2026, 6, 23, 10, 0, 0);
    const twoMinutes = new Date(a.getTime() + 2 * 60_000);
    const thirtyHours = new Date(a.getTime() + 30 * 3_600_000);
    expect(ledgerStamp(twoMinutes.toISOString()).date).toBe(ledgerStamp(a.toISOString()).date);
    expect(ledgerStamp(thirtyHours.toISOString()).date).not.toBe(ledgerStamp(a.toISOString()).date);
  });

  it("the clock half is unchanged from what the ledger shipped", () => {
    const iso = new Date(2026, 6, 23, 14, 22, 6).toISOString();
    const { time } = ledgerStamp(iso);
    expect(time).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(time).toBe(new Date(iso).toLocaleTimeString(undefined, { hour12: false }));
  });

  it("an unparseable stamp degrades to the raw value, never to a wrong date", () => {
    // "NaN-NaN" on screen is the failure mode this replaces.
    expect(ledgerStamp("not-a-date")).toEqual({ date: "", time: "not-a-date" });
    expect(ledgerStamp("")).toEqual({ date: "", time: "" });
  });
});
