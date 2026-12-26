// ConnectionDetail render tests — the mode-adaptive middle and the findings it owns: #74 blast
// radius, #27 reachable ingest URL + no Sync-now for a device push, #1.5 broken banner, the #73/#89
// reconnect degradation on a live stream.

import "../../api/test-dom";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectorDetail, ConnectorStatus, Freshness, FreshnessState } from "../../api/types";

const h = vi.hoisted(() => ({
  detail: null as ConnectorDetail | null,
  all: [] as ConnectorStatus[] | undefined,
  banks: [] as unknown[],
  // The credentialId map the detail wire proves (the list wire lacks it). Keyed by connectionId.
  creds: {} as Record<string, string | undefined>,
  resolved: true,
}));

vi.mock("../../api/hooks", () => ({
  useConnector: () => ({ data: h.detail, isLoading: false, isError: false }),
  useConnectors: () => ({ data: h.all, isLoading: false, isError: false }),
  useFinanceBanks: () => ({ data: h.banks, isLoading: false, isError: false }),
  useInvalidateConnectors: () => () => undefined,
  useInvalidateData: () => () => undefined,
}));

// The credential-resolution seam is stubbed so siblings are computed from a KNOWN credentialId map
// (proven from the detail wire in production), never from the provider string.
vi.mock("./credentials", () => ({
  useConnectorCredentials: () => ({
    credentialIdOf: (id: string) => h.creds[id],
    resolved: h.resolved,
  }),
}));

import { ConnectionDetail, HOME_ASSISTANT_PROVIDER } from "./ConnectionDetail";
import { SYNC_STILL_RUNNING } from "./model";
import { RestError, api } from "../../api/client";
import { ToastProvider } from "../../kit";
import { PROVIDERS, REMOTE_ACCESS_GUIDE_URL, guideUrl } from "../connect/catalog";

function fresh(state: FreshnessState, over: Partial<Freshness> = {}): Freshness {
  return { state, last_heard_at: "2026-07-23T12:00:00Z", next_expected_at: null, stream_state: null, error: null, ...over };
}
function detail(over: Partial<ConnectorDetail>): ConnectorDetail {
  return {
    connectionId: "c1", provider: "apple", sector: "mail", status: "active",
    last_synced_at: "2026-07-23T12:00:00Z", last_error: null, last_error_at: null,
    policy_mode: "poll", next_sync_at: null, scopes: [],
    credential: { status: "active", expires_at: null },
    webhook_secret_set_at: null, sync_window_days: 180,
    sync_interval_sec: null, min_interval_sec: 300, default_interval_sec: 900,
    cached_count: 2626, push_kind: null, freshness: fresh("ok"),
    credentialId: "cred-1", counts: {}, ...over,
  };
}

function renderDetail() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/sources/c1"]}>
        <Routes>
          <Route path="/sources/:connectionId" element={<ConnectionDetail />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** The innermost elements whose WHOLE text is `text` — for a sentence that a link splits into parts. */
function byWholeText(text: string | RegExp): HTMLElement[] {
  const hit = (el: Element | null) =>
    el != null && (typeof text === "string" ? el.textContent === text : text.test(el.textContent ?? ""));
  return screen.queryAllByText((_, el) => hit(el) && ![...(el?.children ?? [])].some((child) => hit(child)));
}

/** Words per sentence of a rendered text, by the cut list's rule (a token with a letter or a digit). */
function sentenceLengths(text: string): number[] {
  return text
    .split(/(?<=[.?!])\s+/)
    .map((sentence) => sentence.split(/\s+/).filter((t) => /[\p{L}\p{N}{]/u.test(t)).length)
    .filter((n) => n > 0);
}

afterEach(() => {
  cleanup();
  h.detail = null;
  h.all = [];
  h.banks = [];
  h.creds = {};
  h.resolved = true;
});

describe("ConnectionDetail", () => {
  it("a shared Apple credential names its full blast radius (#74)", () => {
    h.detail = detail({ connectionId: "c1", provider: "apple", sector: "mail", credentialId: "cred-apple" });
    h.all = [
      { ...detail({ connectionId: "c1", sector: "mail" }) } as ConnectorStatus,
      { ...detail({ connectionId: "c2", sector: "calendar" }) } as ConnectorStatus,
      { ...detail({ connectionId: "c3", sector: "contacts" }) } as ConnectorStatus,
    ];
    // All three connections resolve to the SAME credential — the genuine shared case.
    h.creds = { c1: "cred-apple", c2: "cred-apple", c3: "cred-apple" };
    renderDetail();
    // the shared-credential callout enumerates the siblings
    expect(screen.getByText(/also feeds Calendar and Contacts/)).toBeTruthy();
    // the revoke lifecycle row names all three and offers "Revoke all 3"
    expect(screen.getByText(/Disconnects Mail, Calendar and Contacts/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Revoke all 3" })).toBeTruthy();
  });

  it("titles an Apple connection iCloud in the masthead, the breadcrumb and the shared-credential note", () => {
    // The `apple` credential was called "iCloud" where you create it and "Apple" where you manage
    // it, while "Apple" already named a different provider (Apple Health) on the same list — so a
    // user could not tell which row their new credential had become (§18.4.1). The provider KEY is
    // untouched; this is display vocabulary only, and it must be the same word on all three slots.
    h.detail = detail({ connectionId: "c1", provider: "apple", sector: "mail", credentialId: "cred-apple" });
    h.all = [
      { ...detail({ connectionId: "c1", sector: "mail" }) } as ConnectorStatus,
      { ...detail({ connectionId: "c2", sector: "calendar" }) } as ConnectorStatus,
    ];
    h.creds = { c1: "cred-apple", c2: "cred-apple" };
    renderDetail();
    expect(screen.getByText("iCloud · Mail")).toBeTruthy();
    // the breadcrumb's middle crumb
    const crumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(crumbs.textContent).toContain("iCloud");
    expect(crumbs.textContent).not.toContain("Apple");
    // the shared-credential note and the revoke row's title
    expect(screen.getByText(/This iCloud credential also feeds Calendar/)).toBeTruthy();
    expect(screen.getByText("Revoke the iCloud credential")).toBeTruthy();
    // the mark is shared with Apple Health per the plate, but its accessible NAME is the service
    expect(screen.getAllByRole("img", { name: "iCloud" }).length).toBeGreaterThan(0);
  });

  it("a second Plaid Item is NOT a sibling — each Item is its own credential (BLOCK 1 / §12.1)", () => {
    // Two Plaid banks, SAME provider "plaid", DIFFERENT credentials. The old provider-equality
    // sibling test treated them as one shared credential → a false "Shared credential" callout and a
    // "Revoke all 2" whose scope revokeCredential(credentialId) never had. Matching on credentialId
    // (not provider) makes them strangers, as the backend model demands (#42).
    h.detail = detail({
      connectionId: "plaid-chase", provider: "plaid", sector: "finance",
      credentialId: "cred-chase", freshness: fresh("ok"),
    });
    h.all = [
      { ...detail({ connectionId: "plaid-chase", provider: "plaid", sector: "finance" }) } as ConnectorStatus,
      { ...detail({ connectionId: "plaid-amex", provider: "plaid", sector: "finance" }) } as ConnectorStatus,
    ];
    h.creds = { "plaid-chase": "cred-chase", "plaid-amex": "cred-amex" };
    h.banks = [
      {
        institution: "Chase", mask: "8830", bankKey: "kc", dedupGroupId: null,
        providers: [{ provider: "plaid", connectionId: "plaid-chase", itemStatus: "ok", lastSyncedAt: null }],
        accountCount: 1, health: "ok", unmergedDuplicate: false, classConflict: false,
      },
    ];
    renderDetail();
    // no fictional shared credential, and no over-stated "Revoke all N" row
    expect(screen.queryByText(/Shared credential/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Revoke all/ })).toBeNull();
  });

  it("Apple Health shows the ingest path (not the loopback console) and has NO Sync now (#27, §1.1)", () => {
    h.detail = detail({
      connectionId: "ah1", provider: "apple_health", sector: "health",
      policy_mode: "push", push_kind: "webhook", webhook_secret_set_at: "2026-07-01T00:00:00Z",
      cached_count: 9943,
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.getAllByText(/\/api\/ingest\/ah1/).length).toBeGreaterThan(0);
    // The reachable-host note. #106 rewrote it — it used to cite an ADR and TWO of the operator's own
    // port numbers (":8443 (ADR 0024) — not this loopback console on :8787"), which are this box's
    // ports and nobody else's. What must survive is the fact that Postern cannot supply the host (now
    // its fold, closed on load), a worked example in the plate's placeholder family, and the guide.
    // MUTATION: drop the fold, or the guide link → red.
    const hostNote = screen.getByText(/Add your remote-access address in front/);
    expect(hostNote.textContent).toMatch(/your-mac\.tailnet\.ts\.net:8443\/api\/ingest\/ah1/);
    expect(hostNote.textContent).not.toMatch(/ADR|loopback|8787/);
    const why = screen.getByRole("button", { name: "Why? why Postern does not fill in the address" });
    expect(why.getAttribute("aria-expanded")).toBe("false");
    const proof = document.getElementById(why.getAttribute("aria-controls") ?? "")!;
    expect(proof.hidden).toBe(true);
    expect(proof.textContent).toMatch(/Postern is not told your remote-access address\. The Console.s own address does not work from your phone\./);
    fireEvent.click(why);
    expect(proof.hidden).toBe(false);
    expect(screen.getByRole("link", { name: "Remote access guide →" }).getAttribute("href")).toBe(REMOTE_ACCESS_GUIDE_URL);
    // Postern cannot pull a device push — there is no Sync now
    expect(screen.queryByRole("button", { name: /Sync now/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Pause receiving/ })).toBeTruthy();
  });

  it("a lapsed Plaid consent raises the attention banner that owns the Reconnect (§1.5)", () => {
    h.detail = detail({
      connectionId: "plaid-chase", provider: "plaid", sector: "finance",
      status: "error", freshness: fresh("error", { error: { message: "consent expired", since: "2026-07-14T00:00:00Z" } }),
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    h.banks = [
      {
        institution: "Chase", mask: "8830", bankKey: "kc", dedupGroupId: null,
        providers: [{ provider: "plaid", connectionId: "plaid-chase", itemStatus: "action_required", lastSyncedAt: null }],
        accountCount: 2, health: "action_required", unmergedDuplicate: false, classConflict: false,
      },
    ];
    renderDetail();
    expect(screen.getByText("This bank needs re-approving.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect at Plaid" })).toBeTruthy();
  });

  // small-debts item 1, review B2: a login Plaid refused is held from polling, and the re-approval's
  // completion is what ends the hold. Mutation: the page never polls the re-approval → red.
  it("Reconnect at Plaid opens the re-approval and polls it until Plaid says it is finished", async () => {
    h.detail = detail({
      connectionId: "plaid-chase", provider: "plaid", sector: "finance",
      status: "error", freshness: fresh("error", { error: { message: "plaid transactions_sync failed: 400 ITEM_LOGIN_REQUIRED", since: null } }),
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    h.banks = [];
    const opened = vi.spyOn(window, "open").mockImplementation(() => null);
    vi.spyOn(api, "plaidRelink").mockResolvedValue({ linkToken: "link-tok-held", hostedLinkUrl: "https://link.example.invalid/h" });
    const poll = vi
      .spyOn(api, "plaidRelinkPoll")
      .mockResolvedValueOnce({ complete: false })
      .mockResolvedValue({ complete: true });
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect at Plaid" }));
    await waitFor(() => expect(opened).toHaveBeenCalled());
    await waitFor(() => expect(poll).toHaveBeenCalledTimes(2), { timeout: 8000 });
    expect(poll).toHaveBeenCalledWith("link-tok-held");
    await new Promise((r) => setTimeout(r, 3000)); // finished: the page stops asking
    expect(poll).toHaveBeenCalledTimes(2);
  }, 15_000);

  // Acceptance 8 of a-console-that-says-less: no control that cannot act. A stream's Reconnect was
  // drawn disabled with a 27-word excuse (which sign-in this source used is not served, #89), and its
  // "Re-sync snapshot" called a sync-now that runs no pull for a push connection (core/lifecycle.ts,
  // `ran: false`), then said "Synced". When the stream is down, the banner says to connect Home
  // Assistant again from Add a source. MUTATION: draw either button again → red.
  it("a stream offers only the controls that act: no disabled Reconnect, no Re-sync that syncs nothing", () => {
    h.detail = detail({
      connectionId: "ha1", provider: HOME_ASSISTANT_PROVIDER, sector: "home",
      policy_mode: "push", push_kind: "stream", freshness: fresh("ok", { stream_state: "connected" }),
      cached_count: 1847,
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.queryByRole("button", { name: /Reconnect/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Re-sync|Sync now/ })).toBeNull();
    expect(screen.queryByText(/can.t tell which sign-in this source used/)).toBeNull();
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
  });

  // False statement 7 of the cut list: "Stream · live" printed for every stream, a down one too — the
  // #39/#40 shape that grammar hard ban 2 forbids. No "live" anywhere on a stream page now; "Stream down"
  // is the served stream_state, and the clock is the one clock. MUTATION: restore the strip's
  // `{ label: "Stream", value: "live" }`, the "Live stream" sub or section, or "last event {t}" → red.
  it("a stream page says no healthy word, down or up, and uses the one clock", () => {
    h.detail = detail({
      connectionId: "ha1", provider: HOME_ASSISTANT_PROVIDER, sector: "home",
      policy_mode: "push", push_kind: "stream", cached_count: 1847,
      freshness: fresh("unreachable", {
        stream_state: "down",
        error: { message: "push stream down", since: "2026-07-23T11:00:00Z", retrying: true, needs_person: false },
        alarm: true,
      }),
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    const down = renderDetail();
    // Per TEXT NODE, not the body's textContent: the strip's figure and label are adjacent nodes, and
    // concatenated they read "cachedliveStream", where a word boundary around "live" never matches.
    const text = () => {
      const walker = document.createTreeWalker(document.body, window.NodeFilter.SHOW_TEXT);
      const words: string[] = [];
      for (let n = walker.nextNode(); n; n = walker.nextNode()) words.push(n.textContent ?? "");
      return words.join("\n");
    };
    expect(text()).not.toMatch(/\blive\b|streaming|last event/i);
    expect(screen.getByText("Stream down")).toBeTruthy();
    expect(screen.getByText(/^Last synced .+ ago$/)).toBeTruthy();
    expect(screen.getByText(/^Push stream/)).toBeTruthy();
    down.unmount();

    h.detail = detail({
      connectionId: "ha1", provider: HOME_ASSISTANT_PROVIDER, sector: "home",
      policy_mode: "push", push_kind: "stream", cached_count: 1847,
      freshness: fresh("ok", { stream_state: "connected" }),
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(text()).not.toMatch(/\blive\b|streaming|last event|Stream down/i);
    // The clock is said once, by the pill's caption.
    expect(screen.getAllByText(/^Last synced .+ ago$/)).toHaveLength(1);
  });

  // The wire value is `home_assistant`; three Console sites (this page's four branches, the
  // Gatehouse PROVIDER_MARK, the lens SourcesBand) keyed on `homeassistant`, which never matches —
  // so an HA connection rendered no provider mark and, worse, its ONLY credential-removal
  // affordance was hidden. The fixtures spelled it the same wrong way, which is why the suite was
  // green while the real box was broken.
  it("a Home Assistant connection renders its provider mark and reaches its revoke row", () => {
    h.detail = detail({
      connectionId: "ha1", provider: HOME_ASSISTANT_PROVIDER, sector: "home",
      policy_mode: "push", push_kind: "stream", freshness: fresh("ok", { stream_state: "connected" }),
      cached_count: 1847, credentialId: "cred-ha",
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    h.creds = { ha1: "cred-ha" };
    renderDetail();
    // the mark, not a blank slot
    expect(screen.getAllByRole("img", { name: "Home Assistant" }).length).toBeGreaterThan(0);
    // the revoke row: HA's token is re-pasteable, so it is offered even though nothing is shared
    expect(screen.getByText("Remove the token")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove token" })).toBeTruthy();
    expect(
      screen.getByText("Deletes the long-lived token from the vault. Home stops immediately."),
    ).toBeTruthy();
  });

  it("pins the Home Assistant wire spelling against the connector that serves it", () => {
    const src = readFileSync(
      fileURLToPath(new URL("../../../../../src/connectors/homeassistant.ts", import.meta.url)),
      "utf8",
    );
    // A fixture cannot vouch for a wire — only the connector can.
    expect(src).toMatch(
      new RegExp(`readonly\\s+provider\\s*=\\s*["']${HOME_ASSISTANT_PROVIDER}["']`),
    );
  });

  // ADR 0023 and this file's own StatusPill rule: there is NO healthy word-badge. A connected
  // stream said so three times — the header dot, the "Last synced" caption, and "Streaming · live".
  // `Stream down` stays, because an exception earns a word.
  it("a healthy live stream carries no word-badge, but a dead one keeps its word", () => {
    h.detail = detail({
      connectionId: "ha1", provider: HOME_ASSISTANT_PROVIDER, sector: "home",
      policy_mode: "push", push_kind: "stream", freshness: fresh("ok", { stream_state: "connected" }),
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    const first = renderDetail();
    expect(screen.queryByText(/Streaming/)).toBeNull();
    expect(screen.queryByText("Stream down")).toBeNull();
    first.unmount();

    h.detail = detail({
      connectionId: "ha1", provider: HOME_ASSISTANT_PROVIDER, sector: "home",
      policy_mode: "push", push_kind: "stream",
      freshness: fresh("error", { stream_state: "down", error: { message: "socket closed", since: null } }),
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.getByText("Stream down")).toBeTruthy();
  });
});

// A REVOKED connection's served freshness state is `disconnected` (core/freshness.ts:121) — its
// credential is deleted from the vault. The page treated that as one more flavour of "broken", so
// the banner said "re-add it from Add a source" directly above the controls' "It resumes on its own
// once the source answers again." It will not. (#96 §6.)
describe("a REMOVED connection never promises a recovery it cannot make (#96 §6)", () => {
  /** A revoked poll connection — the state `revokeCredential` leaves behind. */
  function revoked(over: Partial<ConnectorDetail> = {}): ConnectorDetail {
    return detail({
      connectionId: "c1", provider: "gmail", sector: "mail", status: "revoked",
      credentialId: "cred-gone", freshness: fresh("disconnected"), ...over,
    });
  }

  // MUTATION: let Sync now run for a revoked connection → red.
  it("a removed connection never says syncing resumes on its own, and has no run to ask for", () => {
    h.detail = revoked();
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect((screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/resumes on its own/)).toBeNull();
    // Said once, by the banner; the line under the buttons that said it again is gone.
    expect(byWholeText("Its credential is gone. Re-add Google (app password) from Add a source to start a new connection.")).toHaveLength(1);
    expect(screen.queryByText(/Syncing will not resume/)).toBeNull();
  });

  // MUTATION: hold Sync now for a late poll row again (or say nothing about it) → red.
  it("an overdue poll connection keeps Sync now and says its scheduled syncs are late, never that there is nothing to poll for", () => {
    // The regression guard: the removal copy must NOT be over-applied to every broken state. These controls are
    // drawn only for a source Postern pulls, so a run can always be asked for: "nothing to poll for" was false.
    h.detail = detail({
      connectionId: "c1", provider: "gmail", sector: "mail", status: "active",
      freshness: fresh("stale", { error: { message: "scheduled sync overdue by several cadences", since: null } }),
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect((screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(false);
    // "late" is the served caption's; that Postern runs it again is the banner's. The line under the
    // buttons keeps what the button does.
    expect(screen.getByText("Sync now tries once, right away.")).toBeTruthy();
    expect(screen.queryByText(/nothing to poll for/)).toBeNull();
    expect(screen.queryByText(/gone from the vault/)).toBeNull();
  });

  // small-debts item 1. Mutation: keep Sync now disabled while `error` (or keep the resumes-on-its-own
  // sentence) → red. A refused sign-in is not polled again, so this click is the way back, and it must say so.
  it("a connection in error keeps a live Sync now, and says it is the way back after a fix at the source", () => {
    h.detail = detail({
      connectionId: "c1", provider: "gmail", sector: "mail", status: "error",
      freshness: fresh("error", { error: { message: "gmail: sign-in refused — Gmail did not accept the address or app password.", since: null } }),
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect((screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(false);
    // Truth 9 of the cut list: waiting can cost a day, and Sync now tries at once.
    expect(screen.getByText("A refused sign-in is retried once a day. After you fix it, Sync now tries right away.")).toBeTruthy();
    expect(screen.queryByText(/resumes on its own/)).toBeNull();
    expect(screen.queryByText(/gone from the vault/)).toBeNull();
  });

  it("a removed connection's banner says it was removed, not that it needs attention", () => {
    h.detail = revoked();
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.getByText("Google (app password) · Mail was removed.")).toBeTruthy();
    expect(screen.queryByText(/needs you/)).toBeNull();
    expect(byWholeText("Its credential is gone. Re-add Google (app password) from Add a source to start a new connection.")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Add a source" }).getAttribute("href")).toBe("/connect");
  });

  it("a removed Plaid bank is not offered Reconnect at Plaid", () => {
    // A removed Plaid item is REMOVED, not lapsed: the hosted update flow has no credential to
    // update, so both the banner action and its "needs re-approving" cause would be false.
    h.detail = revoked({ connectionId: "plaid-chase", provider: "plaid", sector: "finance" });
    h.all = [{ ...h.detail } as ConnectorStatus];
    h.banks = [
      {
        institution: "Chase", mask: "8830", bankKey: "kc", dedupGroupId: null,
        providers: [{ provider: "plaid", connectionId: "plaid-chase", itemStatus: "ok", lastSyncedAt: null }],
        accountCount: 2, health: "ok", unmergedDuplicate: false, classConflict: false,
      },
    ];
    renderDetail();
    expect(screen.queryByRole("button", { name: "Reconnect at Plaid" })).toBeNull();
    expect(screen.queryByText("This bank needs re-approving.")).toBeNull();
    expect(screen.getByText("Plaid · Finance was removed.")).toBeTruthy();
  });

  it("a removed connection's next-check cell claims nothing", () => {
    h.detail = revoked();
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    // "on hold" promises a resumption; "—" claims nothing.
    expect(screen.queryByText("on hold")).toBeNull();
    // The grammar's word (freshness-grammar.md, "Next check ~{t}"). MUTATION: "Next poll" again → red.
    expect(screen.getByText("Next check")).toBeTruthy();
    expect(screen.queryByText("Next poll")).toBeNull();
    expect(screen.getByText("—")).toBeTruthy();
  });

  it("a removed connection is not offered a revoke it cannot perform", () => {
    // Home Assistant is the case that shows it: its re-pasteable token earns the revoke row even
    // when nothing is shared — but not once the token is already gone.
    h.detail = revoked({
      connectionId: "ha1", provider: HOME_ASSISTANT_PROVIDER, sector: "home",
      policy_mode: "poll", push_kind: null,
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    h.creds = { ha1: "cred-gone" };
    renderDetail();
    expect(screen.queryByRole("button", { name: "Remove token" })).toBeNull();
    expect(screen.queryByText("Remove the token")).toBeNull();
    // Disconnect STAYS — purging the cached rows and the connector row is still a real effect.
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(
      screen.getAllByText("Removes Home's cached data and this connection row.").length,
    ).toBeGreaterThan(0);
  });

  it("pausing is disabled for a removed connection, but the control stays drawn", () => {
    h.detail = revoked();
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    const pause = screen.getByRole("button", { name: "Pause syncing" }) as HTMLButtonElement;
    expect(pause.disabled).toBe(true);
  });

  it("a revoked sibling is not counted in the shared-credential blast radius", () => {
    // A revoked sibling would OVERSTATE what a revoke removes — a false claim on a destructive
    // confirm. Two live sectors + one revoked, all on the same credential.
    h.detail = detail({
      connectionId: "c1", provider: "apple", sector: "mail", credentialId: "cred-apple",
    });
    h.all = [
      { ...detail({ connectionId: "c1", sector: "mail" }) } as ConnectorStatus,
      { ...detail({ connectionId: "c2", sector: "calendar" }) } as ConnectorStatus,
      {
        ...detail({ connectionId: "c3", sector: "contacts", status: "revoked" }),
      } as ConnectorStatus,
    ];
    h.creds = { c1: "cred-apple", c2: "cred-apple", c3: "cred-apple" };
    renderDetail();
    // The two consequences are said at the buttons (the Disconnect and Revoke rows), once each.
    expect(screen.getByText("This iCloud credential also feeds Calendar.")).toBeTruthy();
    expect(screen.queryByText(/also feeds Calendar and Contacts/)).toBeNull();
    // …and the revoke verb counts only what it will really take down
    expect(screen.getByRole("button", { name: "Revoke all 2" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Revoke all 3" })).toBeNull();
  });
});

// ── #134: Disconnect / Revoke reveal the typed confirm IN VIEW ────────────────
//
// The confirm host is the LAST child of this page (below the lifecycle rows), so the revealed
// ConfirmBar sat below the fold — same live-caught shape as the SourcesPage Remove. The scroll is
// the kit ConfirmBar's (reveal = in view); this asserts BOTH of this page's reveal sites reach it.
describe("revealing a typed confirm brings it into view (#134)", () => {
  /** The #112 spy pattern — jsdom has no layout, so scrollIntoView is absent; the stub lets the
   *  test assert the CALL without a scroll position jsdom cannot have. */
  function withScrollSpy<T>(body: (calls: Element[]) => T): T {
    const calls: Element[] = [];
    const proto = window.Element.prototype as unknown as { scrollIntoView?: () => void };
    const had = "scrollIntoView" in proto;
    proto.scrollIntoView = function spy(this: Element): void {
      calls.push(this);
    };
    try {
      return body(calls);
    } finally {
      if (!had) delete proto.scrollIntoView;
    }
  }

  it("clicking Disconnect scrolls the revealed confirm into view", () => {
    // MUTATION: delete the mount effect in kit/ConfirmBar.tsx → zero calls, red.
    h.detail = detail({ connectionId: "c1", provider: "gmail", sector: "mail" });
    h.all = [{ ...h.detail } as ConnectorStatus];
    withScrollSpy((calls) => {
      renderDetail();
      expect(calls).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].textContent).toContain("Type disconnect to confirm");
    });
  });

  it("clicking the revoke row's seal scrolls that confirm into view too", () => {
    // Home Assistant earns the revoke row without siblings (re-pasteable token) — the second
    // reveal site on this page.
    h.detail = detail({
      connectionId: "ha1", provider: HOME_ASSISTANT_PROVIDER, sector: "home", credentialId: "cred-ha",
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    h.creds = { ha1: "cred-ha" };
    withScrollSpy((calls) => {
      renderDetail();
      fireEvent.click(screen.getByRole("button", { name: "Remove token" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].textContent).toContain("Type Home Assistant to confirm");
    });
  });
});

// ── #111 / #107 §3: the masthead mark is keyed off the served domain ──────────
describe("the connection masthead wears the bank's own mark, from the stable identifier", () => {
  it("a Plaid bank's mark comes from orgDomain, not from how its provider spells the name", () => {
    // "Citibank" is the example that made #89's case — a display string no alias table knew. Its approved
    // treatment (C on Citi blue) is reachable ONLY from `citi.com`; the name alone gives the warm-ink
    // initial, and the initial is "C" either way — so the assertion is the HEX.
    //
    // MUTATION: drop `orgDomain={bank?.orgDomain}` where ConnectionDetail hands the card to DetailBody,
    // or drop the prop off `<InstitutionMark>` → the ground becomes the neutral ink, red.
    h.detail = detail({ connectionId: "plaid-citi", provider: "plaid", sector: "finance" });
    h.all = [{ ...h.detail } as ConnectorStatus];
    h.banks = [
      {
        institution: "Citibank", orgDomain: "https://www.citi.com/", mask: "4001", bankKey: "cm:citi|4001|USD",
        dedupGroupId: null,
        providers: [{ provider: "plaid", connectionId: "plaid-citi", itemStatus: "ok", lastSyncedAt: null }],
        accountCount: 2, health: "ok", unmergedDuplicate: false, classConflict: false,
      },
    ];
    const { container } = renderDetail();
    const tile = container.querySelector<HTMLElement>('[style*="--institution-mark-ground"]');
    expect(tile).not.toBeNull();
    expect(tile!.getAttribute("style")).toContain("#056DAE");
    expect(tile!.getAttribute("style")).not.toContain("#2A2118");
    expect(tile!.textContent).toBe("C");
  });
});

// ADR 0043 §4 — the same-account question, on the side that waits for it. A Google connection paused
// while the OTHER Google path reads its sector resumes only with the person's answer; the toast that
// said so is gone in seconds, and THIS page is where the person answers, so the reason stays here.
// The gateway's count of entries it could not read (freshness.unreadable): said on the connection's own
// health, in the gateway's words, and never as an alarm. MUTATION: drop the line from StatusPill → red.
describe("entries this connection could not read", () => {
  it("are said beside its health, in the gateway's words, and nothing is said without them", () => {
    const message = "1 entry could not be read; it keeps what was read before, or is missing if it was never read";
    h.detail = detail({
      provider: "gmail",
      sector: "calendar",
      freshness: { ...fresh("ok"), unreadable: { count: 1, message } },
    });
    h.all = [h.detail as ConnectorStatus];
    renderDetail();
    expect(screen.getByText(message)).toBeTruthy();
    cleanup();

    h.detail = detail({ provider: "gmail", sector: "calendar", freshness: { ...fresh("ok"), unreadable: null } });
    h.all = [h.detail as ConnectorStatus];
    renderDetail();
    expect(screen.queryByText(/could not be read/)).toBeNull();
  });
});

describe("a paused Google connection that the other Google path also reads asks the question where it is answered", () => {
  const appPassword = (sector: string) =>
    detail({ connectionId: `gm-${sector}`, provider: "gmail", sector, credentialId: "cred-gm" }) as ConnectorStatus;
  const signIn = (sector: string) =>
    detail({ connectionId: `g-${sector}`, provider: "google", sector, credentialId: "cred-g" }) as ConnectorStatus;
  afterEach(() => vi.restoreAllMocks());

  // MUTATION: render the callout unconditionally, or never → red in one of the two cells.
  it("names the app password and both answers, beside a Resume that says what it answers", () => {
    h.detail = detail({ connectionId: "c1", provider: "google", sector: "calendar", status: "paused", credentialId: "cred-g" });
    h.all = [h.detail as ConnectorStatus, appPassword("calendar")];
    renderDetail();
    expect(screen.getByText("Also read by Google (app password)")).toBeTruthy();
    // Truth 12 of the cut list: the same account by both paths gives every item twice, so it asks. The
    // label says what reads it and the pill that it is paused; the text is the question and its answers.
    expect(
      screen.getByText(
        "Another Google account: press Resume as another account. Same account: disconnect one, or an agent sees each item twice.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume as another account" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
  });

  // The gateway refuses a resume of this row without the answer (409 read_by_both_paths), so the one
  // Resume beside the question carries it. MUTATION: drop the answer from the resume call → red.
  it("Resume as another account sends the answer, and a plain Resume elsewhere sends none", async () => {
    const resume = vi.spyOn(api, "resume").mockResolvedValue({ connectionId: "c1", status: "active" });
    h.detail = detail({ connectionId: "c1", provider: "google", sector: "calendar", status: "paused", credentialId: "cred-g" });
    h.all = [h.detail as ConnectorStatus, appPassword("calendar")];
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Resume as another account" }));
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    expect(resume).toHaveBeenCalledWith("c1", { anotherAccount: true });
    cleanup();

    resume.mockClear();
    h.detail = detail({ connectionId: "c1", provider: "google", sector: "calendar", status: "paused", credentialId: "cred-g" });
    h.all = [h.detail as ConnectorStatus, appPassword("contacts")];
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    expect(resume).toHaveBeenCalledWith("c1", undefined);
  });

  // The gateway refuses a manual sync of a held row too; the button says why it waits, not a 409 later.
  // MUTATION: leave Sync now enabled while held → red.
  it("Sync now waits for the answer, with its reason beside it", () => {
    const sync = vi.spyOn(api, "syncNow");
    h.detail = detail({ connectionId: "c1", provider: "google", sector: "contacts", status: "paused", credentialId: "cred-g" });
    h.all = [h.detail as ConnectorStatus, appPassword("contacts")];
    renderDetail();
    const button = screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(sync).not.toHaveBeenCalled();
    expect(screen.getByText("Sync now waits for your answer above.")).toBeTruthy();
  });

  // The gateway asks in both directions: an app-password connection paused while sign-in reads its
  // sector waits for the same answer. MUTATION: keep the old google-only condition → red.
  it("asks on the app-password side too, naming Google sign-in", () => {
    h.detail = detail({ connectionId: "c1", provider: "gmail", sector: "calendar", status: "paused", credentialId: "cred-gm" });
    h.all = [h.detail as ConnectorStatus, signIn("calendar")];
    renderDetail();
    expect(screen.getByText("Also read by Google (sign-in)")).toBeTruthy();
    expect(screen.getByText(/^Another Google account: press Resume as another account\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume as another account" })).toBeTruthy();
  });

  // The person answered "another account" while connecting, then paused the app-password calendar
  // themselves: both paths read it, so the gateway refuses a resume without the answer. The page cannot
  // tell who paused it, and does not need to: the one Resume it offers carries the answer.
  // MUTATION: send no answer from the app-password side (`otherPath` google-only) → red.
  it("an app-password calendar the person paused, beside sign-in, resumes with the answer", async () => {
    const resume = vi.spyOn(api, "resume").mockResolvedValue({ connectionId: "c1", status: "active" });
    h.detail = detail({ connectionId: "c1", provider: "gmail", sector: "calendar", status: "paused", credentialId: "cred-gm" });
    h.all = [h.detail as ConnectorStatus, { ...signIn("calendar"), status: "active" }];
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Resume as another account" }));
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    expect(resume).toHaveBeenCalledWith("c1", { anotherAccount: true });
  });

  // Until the list is in, whether the question applies is unknown: a plain Resume could be refused with
  // words meant for an agent. MUTATION: never set `heldUnknown` (Resume enabled while loading) → red.
  it("until the connection list is in, Resume waits and says why", () => {
    const resume = vi.spyOn(api, "resume").mockResolvedValue({ connectionId: "c1", status: "active" });
    h.detail = detail({ connectionId: "c1", provider: "gmail", sector: "calendar", status: "paused", credentialId: "cred-gm" });
    h.all = undefined;
    renderDetail();
    const button = screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(resume).not.toHaveBeenCalled();
    expect(screen.getByText("Checking which Google connections read this sector.")).toBeTruthy();
    cleanup();

    // Another provider never waits for it.
    h.detail = detail({ connectionId: "c1", provider: "apple", sector: "calendar", status: "paused" });
    h.all = undefined;
    renderDetail();
    expect((screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement).disabled).toBe(false);
  });

  // The list can be older than the gateway: the gateway's refusal names the field an agent sends, and a
  // person never sees a field name. MUTATION: drop the `read_by_both_paths` branch in onError → red.
  it("a resume refused because both paths read the sector is said in words, never the field name", async () => {
    const agentWords =
      'Google sign-in also reads calendar here. Send {"anotherAccount": true} to resume it (invented).';
    vi.spyOn(api, "resume").mockRejectedValue(
      new RestError(409, agentWords, { error: agentWords, code: "read_by_both_paths" }),
    );
    h.detail = detail({ connectionId: "c1", provider: "gmail", sector: "calendar", status: "paused", credentialId: "cred-gm" });
    h.all = [h.detail as ConnectorStatus];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={["/sources/c1"]}>
            <Routes>
              <Route path="/sources/:connectionId" element={<ConnectionDetail />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(
      await screen.findByText("Google (sign-in) also reads Calendar here. Answer the question on this page first."),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain("anotherAccount");
  });

  it("says nothing once it runs, when the other path reads another sector, or for another provider", () => {
    h.detail = detail({ connectionId: "c1", provider: "google", sector: "calendar", status: "active", credentialId: "cred-g" });
    h.all = [h.detail as ConnectorStatus, appPassword("calendar")];
    renderDetail();
    expect(screen.queryByText("Also read by Google (app password)")).toBeNull();
    expect((screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(false);
    cleanup();

    h.detail = detail({ connectionId: "c1", provider: "google", sector: "calendar", status: "paused", credentialId: "cred-g" });
    h.all = [h.detail as ConnectorStatus, appPassword("contacts")];
    renderDetail();
    expect(screen.queryByText("Also read by Google (app password)")).toBeNull();
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
    cleanup();

    h.detail = detail({ connectionId: "c1", provider: "apple", sector: "calendar", status: "paused", credentialId: "cred-a" });
    h.all = [h.detail as ConnectorStatus, appPassword("calendar"), signIn("calendar")];
    renderDetail();
    expect(screen.queryByText(/Also read by/)).toBeNull();
  });
});

// when-a-source-goes-quiet.md, Part 1: only a failure that needs the person asks them to reconnect, and a
// failure Postern does not know to be theirs never claims there is nothing to do (review B2). Every tuple
// below is what the gateway serves (src/core/freshness.ts), flags included.
describe("only a failure that needs the person asks them to reconnect", () => {
  const failing = (over: Partial<NonNullable<Freshness["error"]>> = {}) => ({
    message: "gmail: sync failed",
    since: "2026-07-23T11:00:00Z",
    retrying: true,
    needs_person: false,
    ...over,
  });

  // Truth 8 of the cut list, the grammar's four facts when `needs_person` is false — not syncing (the
  // cause), since when (the one clock), Postern does not know why and tries again, what can cause it —
  // with connecting again as a sentence, never the banner's action. The one banner where "one sentence"
  // bends, so it is said in short sentences. MUTATION: the banner's Re-add note ignores needsPerson → red.
  // MUTATION: drop any one of the four facts, or say "since" again in place of the clock → red.
  it("a failure Postern tries again is loud, says it is not syncing and why it may be, and offers connecting again", () => {
    h.detail = detail({ provider: "gmail", status: "error", freshness: fresh("error", { error: failing(), alarm: true }) });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.getByText("Google (app password) · Mail is not syncing.")).toBeTruthy(); // loud, not "needs you"
    expect(screen.queryByText(/needs you/)).toBeNull();
    expect(screen.queryByText(/Do what the message says/)).toBeNull();
    expect(screen.queryByText(/Nothing to reconnect/)).toBeNull();
    const [note] = byWholeText(
      /^Last synced .+ ago\. Postern does not know why and tries again\. A changed password or withdrawn consent can cause this\. If so, connect Google \(app password\) again from Add a source\.$/,
    );
    expect(note).toBeTruthy();
    expect(Math.max(...sentenceLengths(note.textContent ?? ""))).toBeLessThanOrEqual(14);
    expect(screen.getByRole("link", { name: "Add a source" }).getAttribute("href")).toBe("/connect");
    expect(screen.getByText("Sync now tries once, right away.")).toBeTruthy();
    expect(screen.queryByText(/refused sign-in/)).toBeNull();
    expect((screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText("on hold")).toBeNull();
    expect(screen.getByText("retrying")).toBeTruthy(); // the next-poll cell
  });

  it("a refused sign-in still asks, as before", () => {
    h.detail = detail({
      provider: "gmail",
      status: "error",
      freshness: fresh("error", { error: failing({ message: "gmail: sign-in refused", retrying: false, needs_person: true }), alarm: true }),
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.getByText("Google (app password) · Mail needs you.")).toBeTruthy();
    expect(byWholeText(/^Do what the message says\. If the sign-in changed, re-add Google \(app password\) from Add a source\. Why\?/)).toHaveLength(1);
    expect(screen.getByText(/^A refused sign-in is retried once a day\./)).toBeTruthy();
    expect(screen.queryByText(/Postern does not know why/)).toBeNull();
    expect(screen.getByText("on hold")).toBeTruthy();
  });

  // The mechanism behind "re-add it" is the proof, not the claim: it folds (FoldedNote), closed on load,
  // opened by the person, and the remedy stays on its line. MUTATION: render the reason inline again, or
  // drop it → red.
  it("folds why Postern cannot reconnect it, closed until the person opens it", () => {
    h.detail = detail({
      provider: "gmail",
      status: "error",
      freshness: fresh("error", { error: failing({ message: "gmail: sign-in refused", retrying: false, needs_person: true }), alarm: true }),
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    const why = screen.getByRole("button", { name: "Why? why Postern cannot reconnect it" });
    expect(why.getAttribute("aria-expanded")).toBe("false");
    const proof = document.getElementById(why.getAttribute("aria-controls") ?? "")!;
    expect(proof.hidden).toBe(true);
    expect(proof.textContent).toBe("Postern cannot tell which sign-in this source used, so it cannot start one.");
    fireEvent.click(why);
    expect(why.getAttribute("aria-expanded")).toBe("true");
    expect(proof.hidden).toBe(false);
  });

  // Review B1: a failure the classification says is the person's (an API to enable), which the scheduler
  // still polls. MUTATION: the StateControls branch for it is dropped → the refusal sentence shows → red.
  // Fix round F7: "Retrying will not clear this." is false once the cause is fixed — Postern's own next try
  // then clears it. MUTATION: restore those words → RED.
  it("a failure that is the person's while Postern still polls it asks them, and says it clears only once fixed", () => {
    h.detail = detail({
      provider: "google",
      sector: "calendar",
      status: "error",
      freshness: fresh("error", {
        error: failing({ message: "google: calendar fetch returned 403 — the Google Calendar API is not enabled", needs_person: true }),
        alarm: true,
      }),
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.getByText(/^Do what the message says\./)).toBeTruthy();
    expect(screen.getByText("This does not clear until the cause is fixed. After you fix it, Sync now tries right away.")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Retrying will not clear/);
    expect(screen.queryByText(/— trying again/)).toBeNull(); // no promise that another try clears it
  });

  // MUTATION: the Plaid banner action or its "re-approving" cause ignores needsPerson → red.
  it("a Plaid bank whose sync failed in passing is not told to re-approve, and is offered it below", () => {
    h.detail = detail({
      connectionId: "plaid-chase", provider: "plaid", sector: "finance", status: "error",
      freshness: fresh("error", { error: failing({ message: "plaid transactions_sync failed: 400 INSTITUTION_DOWN" }), alarm: true }),
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.queryByText("This bank needs re-approving.")).toBeNull();
    expect(screen.getByText("Plaid · Finance is not syncing.")).toBeTruthy();
    // The consent control the banner's sentence names stays below; the banner offers nothing of its own.
    expect(screen.getAllByRole("button", { name: "Reconnect at Plaid" })).toHaveLength(1);
    expect(byWholeText(/If so, re-approve the bank with Reconnect at Plaid below\.$/)).toHaveLength(1);
  });

  // MUTATION: ask the person on error.needs_person alone, ignoring the served word → red.
  it("a bank link the served word says needs the person asks for re-approval, though its tuple is calm (a dead link)", () => {
    h.detail = detail({ connectionId: "c1", provider: "plaid", sector: "finance", status: "active", freshness: fresh("ok"), health_word: "needs_person" });
    h.all = [{ ...h.detail } as ConnectorStatus];
    const { container } = renderDetail();
    expect(screen.getByText("This bank needs re-approving.")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Reconnect at Plaid" }).length).toBeGreaterThan(0);
    // MUTATION: fold "needs the person" into "not syncing" → red. Its syncs run on time: nothing says otherwise.
    expect(container.textContent ?? "").not.toMatch(/scheduled syncs are late|on hold|not syncing/);
  });

  // MUTATION: StateControls keeps Sync now disabled for a loud retrying row → red.
  it("a connection retrying past its bound is loud, keeps Sync now, and is not held", () => {
    h.detail = detail({ provider: "gmail", freshness: fresh("stale", { error: failing({ message: "gmail: calendar server returned 503" }), alarm: true }) });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.getByText("Google (app password) · Mail is not syncing.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/Syncing is held until/)).toBeNull();
    expect(screen.queryByText(/re-add Google/i)).toBeNull();
  });

  it("a loud connection no attempt of which failed (overdue) says Postern does not know why, and offers connecting again", () => {
    h.detail = detail({
      provider: "gmail",
      freshness: fresh("stale", {
        error: { message: "scheduled sync overdue by several cadences", since: "2026-07-23T09:00:00Z", retrying: false, needs_person: false },
        alarm: true,
      }),
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    // Not retried: the same four facts without "and tries again".
    const [note] = byWholeText(/^Last synced .+ ago\. Postern does not know why\. A changed password/);
    expect(note).toBeTruthy();
    expect(note.textContent).toMatch(/connect Google \(app password\) again from Add a source\.$/);
    expect(note.textContent).not.toMatch(/tries again/);
    expect(screen.queryByText(/Nothing to reconnect/)).toBeNull();
  });

  it("a connection retrying inside its bound is calm: no banner, its pill says Retrying", () => {
    h.detail = detail({ provider: "gmail", freshness: fresh("syncing", { error: failing({ message: "gmail: calendar server returned 503" }), alarm: false }) });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.queryByText(/needs you|is not syncing\./)).toBeNull();
    expect(screen.getByText("Retrying")).toBeTruthy();
    expect(screen.getByText(/gmail: calendar server returned 503 · .* — trying again/)).toBeTruthy();
  });
});

// a-console-that-says-less, Acceptance 8 and the cut list's 4.2: controls that cannot do what they say,
// and texts the code made false, are gone from the page.
describe("the connection page offers what it can do, and says only what is true", () => {
  afterEach(() => vi.restoreAllMocks());

  // "Export this connection" exported the WHOLE gate (`api.exportBundle`), so its title was false and its
  // body corrected it. Settings → "Export everything" is the one place for it. MUTATION: put the row back
  // (or the "Every destructive action…" footer) → red.
  it("has no per-connection export that exports everything, and no design note in the lifecycle", () => {
    const exp = vi.spyOn(api, "exportBundle");
    h.detail = detail({ provider: "gmail", sector: "mail" });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.queryByText(/Export this connection/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Export/ })).toBeNull();
    expect(screen.queryByText(/Every destructive action/)).toBeNull();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(exp).not.toHaveBeenCalled();
  });

  // False statement 8 (N6): "Change it on the Plaid group →" led to a page with no cadence control, and
  // "set once, for all Plaid banks" is not true (the server keeps one cadence per connection). False
  // statement 6: "Reconnect at Plaid" sat on healthy banks. MUTATION: draw the link, the note, or the
  // consent button on a healthy bank again → red.
  it("a healthy Plaid bank shows its own cadence and offers no re-approval and no dead-end link", () => {
    h.detail = detail({
      connectionId: "plaid-chase", provider: "plaid", sector: "finance",
      sync_interval_sec: 21600, min_interval_sec: 7200, default_interval_sec: 21600,
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    h.banks = [
      {
        institution: "Chase", mask: "8830", bankKey: "kc", dedupGroupId: null,
        providers: [{ provider: "plaid", connectionId: "plaid-chase", itemStatus: "ok", lastSyncedAt: null }],
        accountCount: 1, health: "ok", unmergedDuplicate: false, classConflict: false,
      },
    ];
    renderDetail();
    expect(screen.getByText("Sync every")).toBeTruthy();
    expect(screen.getByText("6h")).toBeTruthy();
    expect(screen.queryByText(/Plaid group|set once|for all Plaid banks|drift/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Reconnect at Plaid" })).toBeNull();
    // "read-only" survives from the deleted gloss, as a value on the sub.
    expect(screen.getByText(/^via Plaid · ••••8830 · read-only/)).toBeTruthy();
    expect(screen.getByText("Renews about once a year. If it lapses, Reconnect at Plaid renews it in place.")).toBeTruthy();
  });

  // Cut list 6.8: the help that left the page lives in the provider's field guide, linked at the top,
  // from the connect catalog's ONE derivation (never an address typed here). MUTATION: drop the link, or
  // key it on the display name instead of the served provider → red.
  it("links the provider's field guide in the masthead, from the catalog's one source", () => {
    for (const provider of ["gmail", "apple", "plaid", HOME_ASSISTANT_PROVIDER, "apple_health"]) {
      const def = PROVIDERS.find((p) => p.providerKey === provider)!;
      expect(def).toBeTruthy();
      h.detail = detail({
        provider,
        ...(provider === HOME_ASSISTANT_PROVIDER ? { sector: "home", policy_mode: "push", push_kind: "stream" } : {}),
        ...(provider === "apple_health" ? { sector: "health", policy_mode: "push", push_kind: "webhook" } : {}),
      });
      h.all = [{ ...h.detail } as ConnectorStatus];
      const view = renderDetail();
      const link = screen.getByRole("link", { name: "Field guide →" });
      expect(link.getAttribute("href")).toBe(guideUrl(def));
      expect(link.getAttribute("target")).toBe("_blank");
      view.unmount();
    }
    // A provider the catalog does not carry gets no link, never a guessed one.
    h.detail = detail({ provider: "notion" });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.queryByRole("link", { name: "Field guide →" })).toBeNull();
  });

  // The gateway stops waiting on a sync-now after a bound and the sync goes on in the background
  // (`timed_out`, core/lifecycle.ts). "Synced — 0 updated." said it had finished. MUTATION: drop the
  // timed-out branch → red.
  it("a sync still running when the gateway stops waiting is not called synced", async () => {
    vi.spyOn(api, "syncNow").mockResolvedValue({ connectionId: "c1", provider: "gmail", mode: "poll", ran: true, timed_out: true, note: "sync still running" });
    h.detail = detail({ provider: "gmail" });
    h.all = [{ ...h.detail } as ConnectorStatus];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={["/sources/c1"]}>
            <Routes>
              <Route path="/sources/:connectionId" element={<ConnectionDetail />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
    expect(await screen.findByText(SYNC_STILL_RUNNING)).toBeTruthy();
    expect(screen.queryByText(/^Synced/)).toBeNull();
  });
});

// ── after-an-erase-a-bank-is-told-truly.md: a bank whose link is gone, and a Disconnect Plaid did not confirm ──
describe("a Plaid bank whose link is gone, and a Disconnect that Plaid did not confirm", () => {
  /** The tuple the gateway serves for a bank link removed at Plaid (src/core/freshness.ts LINK_GONE_MESSAGE). */
  const GONE_MESSAGE = "the bank link was removed at Plaid when its data was erased; add the bank again, as a new connection, to read it";
  const gone = () =>
    detail({
      connectionId: "c1", provider: "plaid", sector: "finance", status: "active", health_word: "needs_person",
      freshness: fresh("error", { alarm: true, error: { message: GONE_MESSAGE, since: null, retrying: false, needs_person: true, link_gone: true } }),
    });

  function renderWithRoutes() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={["/sources/c1"]}>
            <Routes>
              <Route path="/sources/:connectionId" element={<ConnectionDetail />} />
              <Route path="/connect/:provider" element={<p>connect screen</p>} />
              <Route path="/sources" element={<p>sources list</p>} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
  }

  // MUTATION: drop the linkGone branches (cause and action) → the page says "needs re-approving" and offers the
  // update-mode Reconnect for a void token → red.
  it("says the link is gone, shows the served reason, and leads to adding the bank again, never to Reconnect", async () => {
    const relink = vi.spyOn(api, "plaidRelink");
    h.detail = gone();
    h.all = [h.detail as ConnectorStatus];
    renderWithRoutes();
    expect(screen.getByText("This bank's link is gone.")).toBeTruthy();
    // The served reason, as served (the pill's caption and the banner's detail both carry it, as for any error).
    expect(screen.getAllByText(new RegExp(`^${GONE_MESSAGE}`)).length).toBeGreaterThan(0);
    expect(screen.getByText("Then disconnect this entry. It cannot sync again.")).toBeTruthy();
    expect(screen.queryByText("This bank needs re-approving.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Reconnect at Plaid" })).toBeNull();
    // Nothing to run: a sync of a void link cannot help, and nothing is "on hold".
    expect((screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText("on hold")).toBeNull();
    expect(screen.getByText("Removes this entry. Its link at Plaid is already gone.")).toBeTruthy();
    for (const t of ["This bank's link is gone.", "Then disconnect this entry. It cannot sync again."]) {
      for (const n of sentenceLengths(t)) expect(n).toBeLessThanOrEqual(14);
    }
    fireEvent.click(screen.getByRole("button", { name: "Add the bank again" }));
    expect(await screen.findByText("connect screen")).toBeTruthy();
    expect(relink).not.toHaveBeenCalled();
  });

  // MUTATION: the onError branch for plaid_not_unlinked is dropped → the refusal is a passing toast and the
  // person has no way to finish → red. MUTATION: "Remove here only" sends no removeEvenIfStillLinked → red.
  it("a Disconnect Plaid did not confirm keeps the bank, says so in view, and offers Try again or Remove here only", async () => {
    const words = "Plaid did not confirm the unlink, so nothing was removed. (invented)";
    const disconnect = vi
      .spyOn(api, "disconnectConnection")
      .mockRejectedValueOnce(new RestError(409, words, { error: words, code: "plaid_not_unlinked" }))
      .mockRejectedValueOnce(new RestError(409, words, { error: words, code: "plaid_not_unlinked" }))
      .mockResolvedValueOnce({ connectionId: "c1", deleted: {}, credentialRemoved: true, plaid: { unlinked: false } });
    h.detail = detail({ connectionId: "c1", provider: "plaid", sector: "finance", status: "active" });
    h.all = [h.detail as ConnectorStatus];
    renderWithRoutes();

    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    fireEvent.change(screen.getByLabelText(/Type disconnect to confirm/), { target: { value: "disconnect" } });
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Finance" }));
    expect(await screen.findByText("Plaid did not confirm the unlink")).toBeTruthy();
    expect(screen.getByText(/Nothing was removed\. If you remove it here only, Plaid may keep the link, and bill it\./)).toBeTruthy();
    expect(disconnect).toHaveBeenLastCalledWith("c1", "c1", undefined);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(disconnect).toHaveBeenCalledTimes(2));
    expect(disconnect).toHaveBeenLastCalledWith("c1", "c1", undefined);
    expect(await screen.findByText("Plaid did not confirm the unlink")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove here only" }));
    await waitFor(() => expect(disconnect).toHaveBeenLastCalledWith("c1", "c1", { removeEvenIfStillLinked: true }));
    expect(await screen.findByText("Removed here. Plaid did not confirm the unlink.")).toBeTruthy();
    expect(await screen.findByText("sources list")).toBeTruthy();
  });
});

// a-brokerage-by-plaid-links-as-empty, acceptance 4 as decided: a Plaid link that lists an investment account says,
// calmly, that its holdings are not read here, and what reads them. Not an alarm, not an ask.
// MUTATION: drop the Holdings field from PlaidMiddle → red. MUTATION: show it whatever `read` says → the cell
// with read:true goes red. MUTATION: point the link elsewhere than the SimpleFIN connect screen → red.
describe("a Plaid link's investment accounts whose holdings are not read", () => {
  const plaidBank = (holdings: ConnectorDetail["holdings"]) => {
    h.detail = detail({ connectionId: "plaid-sample", provider: "plaid", sector: "finance", holdings });
    h.all = [{ ...h.detail } as ConnectorStatus];
    h.banks = [];
    h.creds = {};
  };
  const NOT_READ = "Investment accounts are listed without their holdings.";

  it("are said beside the bank's controls, with the SimpleFIN way to read them, and no alarm", () => {
    plaidBank({ investment_accounts: 2, read: false, message: "served sentence" });
    renderDetail();
    expect(byWholeText(new RegExp(`^${NOT_READ}`))).toHaveLength(1);
    const link = screen.getByRole("link", { name: /SimpleFIN reads the holdings it sends/ });
    expect(link.getAttribute("href")).toBe("/connect/simplefin");
    expect(screen.getByRole("button", { name: /why holdings are not read here/ }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/needs re-approving/)).toBeNull();
  });

  it.each([
    ["read", { investment_accounts: 1, read: true, message: null }],
    ["no investment account", null],
    ["a gateway that predates the fact", undefined],
  ] as const)("say nothing when %s", (_label, holdings) => {
    plaidBank(holdings);
    renderDetail();
    expect(screen.queryByText(new RegExp(NOT_READ))).toBeNull();
  });
});

// Review S3: a Plaid link that shares no account at all. The headline says that; the page offers only what works for
// certain (Disconnect; SimpleFIN for a brokerage), never "Reconnect at Plaid", which Plaid's reference does not show
// can share an account such a link left out. MUTATION: drop `sharesNone` from the headline → "needs re-approving" → red.
// MUTATION: offer Reconnect at Plaid as the banner's action → red. MUTATION: drop the SimpleFIN link → red.
describe("a Plaid link that shares no accounts", () => {
  it("says so, offers Disconnect and SimpleFIN, and no reconnect", async () => {
    const message = "this bank link shares no accounts; disconnect it, or use SimpleFIN for a brokerage";
    h.detail = detail({
      connectionId: "plaid-empty", provider: "plaid", sector: "finance", status: "error",
      freshness: fresh("error", { error: { message, since: "2026-07-23T12:00:00Z", retrying: true, needs_person: true }, alarm: true }),
      health_word: "needs_person", shares_no_accounts: true, cached_count: 0,
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    h.banks = [];
    h.creds = {};
    renderDetail();
    expect(screen.getByText("This bank link shares no accounts with Postern.")).toBeTruthy();
    expect(screen.queryByText("This bank needs re-approving.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Reconnect at Plaid" })).toBeNull();
    expect(screen.getByRole("link", { name: "Connect SimpleFIN →" }).getAttribute("href")).toBe("/connect/simplefin");
    // The banner's action is Disconnect (the first such button on the page; the lifecycle row's is the second), and
    // it opens the typed confirm.
    expect(screen.queryByText(/Type disconnect to confirm/)).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Disconnect" })[0]);
    expect(screen.getByText(/Type disconnect to confirm/)).toBeTruthy();
  });

  it("a Plaid bank that needs re-approving for another reason keeps its headline and its Reconnect", () => {
    h.detail = detail({
      connectionId: "plaid-login", provider: "plaid", sector: "finance", status: "error",
      freshness: fresh("error", { error: { message: "plaid transactions_sync failed: 400 ITEM_LOGIN_REQUIRED", since: null, retrying: false, needs_person: true }, alarm: true }),
      health_word: "needs_person", shares_no_accounts: false,
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    h.banks = [];
    renderDetail();
    expect(screen.getByText("This bank needs re-approving.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect at Plaid" })).toBeTruthy();
  });
});
