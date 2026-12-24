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
import { RestError, api } from "../../api/client";
import { ToastProvider } from "../../kit";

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
    // ports and nobody else's. What must survive is the fact that Postern cannot supply the host, and
    // a worked example in the plate's placeholder family.
    const hostNote = screen.getByText(/Postern isn.t told it/);
    expect(hostNote.textContent).toMatch(/your-mac\.tailnet\.ts\.net:8443\/api\/ingest\/ah1/);
    expect(hostNote.textContent).not.toMatch(/ADR|loopback|8787/);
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

  it("a live stream's Reconnect is drawn but disabled, with a reason in the reader's words (#73/#89/#106)", () => {
    h.detail = detail({
      connectionId: "ha1", provider: HOME_ASSISTANT_PROVIDER, sector: "home",
      policy_mode: "push", push_kind: "stream", freshness: fresh("ok", { stream_state: "connected" }),
      cached_count: 1847,
    });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    const reconnect = screen.getByRole("button", { name: "Reconnect" });
    expect((reconnect as HTMLButtonElement).disabled).toBe(true);
    // It carries its reason inline, not in a tooltip — and the reason is about the SOURCE, not about
    // which of our routes serves what. The notice may not disappear (a bare dim is the defect this
    // guards) and may not name our wire.
    const reason = screen.getByText(/can.t tell which sign-in this source used/);
    expect(reason.textContent).toMatch(/Re-add it from Add a source/);
    expect(reason.textContent).not.toMatch(/served|Console|route|mirror/i);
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
    expect(
      screen.getByText(
        "This connection was removed — its credential is gone from the vault. Syncing will not resume on its own; re-add the source to start a new connection.",
      ),
    ).toBeTruthy();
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
    expect(screen.getByText(/Its scheduled syncs are late\. Postern runs it again on its own schedule; Sync now tries once,\s+right away\./)).toBeTruthy();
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
    expect(screen.getByText(/Once it is fixed at the source, Sync now tries once, right away\./)).toBeTruthy();
    expect(screen.queryByText(/resumes on its own/)).toBeNull();
    expect(screen.queryByText(/gone from the vault/)).toBeNull();
  });

  it("a removed connection's banner says it was removed, not that it needs attention", () => {
    h.detail = revoked();
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(
      screen.getByText("Gmail · Mail was removed — its credential is gone from the vault."),
    ).toBeTruthy();
    expect(screen.queryByText(/needs your attention/)).toBeNull();
    expect(
      screen.getByText(
        "Nothing will sync here again. Re-add Gmail from Add a source to start a new connection.",
      ),
    ).toBeTruthy();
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
    expect(
      screen.getByText("Plaid · Finance was removed — its credential is gone from the vault."),
    ).toBeTruthy();
  });

  it("a removed connection's next-poll cell claims nothing", () => {
    h.detail = revoked();
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    // "on hold" promises a resumption; "—" claims nothing.
    expect(screen.queryByText("on hold")).toBeNull();
    expect(screen.getByText("Next poll")).toBeTruthy();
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
      screen.getAllByText(
        "Removes Home's cached data and this connection row. The credential is already gone.",
      ).length,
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
    expect(screen.getByText("This iCloud credential also feeds Calendar. Revoking the credential disconnects all of them; disconnecting just Mail leaves the others flowing.")).toBeTruthy();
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
    expect(screen.getByText("Also read by an app password")).toBeTruthy();
    expect(screen.getByText(/a Google app password also reads Calendar here/)).toBeTruthy();
    expect(screen.getByText(/If this sign-in is another Google account, press Resume as another account/)).toBeTruthy();
    expect(screen.getByText(/If it is the same account, disconnect one of the two/)).toBeTruthy();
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
    expect(screen.getByText(/Sync now waits for your answer above/)).toBeTruthy();
  });

  // The gateway asks in both directions: an app-password connection paused while sign-in reads its
  // sector waits for the same answer. MUTATION: keep the old google-only condition → red.
  it("asks on the app-password side too, naming Google sign-in", () => {
    h.detail = detail({ connectionId: "c1", provider: "gmail", sector: "calendar", status: "paused", credentialId: "cred-gm" });
    h.all = [h.detail as ConnectorStatus, signIn("calendar")];
    renderDetail();
    expect(screen.getByText("Also read by Google sign-in")).toBeTruthy();
    expect(screen.getByText(/Google sign-in also reads Calendar here/)).toBeTruthy();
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
      await screen.findByText("Google sign-in also reads Calendar here. Answer the question on this page first."),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain("anotherAccount");
  });

  it("says nothing once it runs, when the other path reads another sector, or for another provider", () => {
    h.detail = detail({ connectionId: "c1", provider: "google", sector: "calendar", status: "active", credentialId: "cred-g" });
    h.all = [h.detail as ConnectorStatus, appPassword("calendar")];
    renderDetail();
    expect(screen.queryByText("Also read by an app password")).toBeNull();
    expect((screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(false);
    cleanup();

    h.detail = detail({ connectionId: "c1", provider: "google", sector: "calendar", status: "paused", credentialId: "cred-g" });
    h.all = [h.detail as ConnectorStatus, appPassword("contacts")];
    renderDetail();
    expect(screen.queryByText("Also read by an app password")).toBeNull();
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

  // MUTATION: the banner's Re-add note ignores needsPerson → red. MUTATION: the B2 note is dropped, or says
  // there is nothing to do → red.
  it("a failure Postern tries again is loud, says it is not syncing and why it may be, and offers connecting again", () => {
    h.detail = detail({ provider: "gmail", status: "error", freshness: fresh("error", { error: failing(), alarm: true }) });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.getByText("Gmail · Mail is not syncing.")).toBeTruthy(); // loud, not "needs you"
    expect(screen.queryByText(/needs your attention/)).toBeNull();
    expect(screen.queryByText(/Postern can’t clear this by trying again/)).toBeNull();
    expect(screen.queryByText(/Nothing to reconnect/)).toBeNull();
    const note = screen.getByText(/The last sync failed, and Postern does not know why\. It tries again on its own\./);
    expect(note.textContent).toMatch(/It has not synced since .+ ago\./);
    expect(note.textContent).toMatch(/A password changed or a consent withdrawn at the source can cause this; if so, connect Gmail again from Add a source\./);
    expect(screen.getByRole("link", { name: "Add a source" }).getAttribute("href")).toBe("/connect");
    expect(screen.getByText("Postern tries again at the next sync, on its own. Sync now tries once, right away.")).toBeTruthy();
    expect(screen.queryByText(/If the source refused the sign-in/)).toBeNull();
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
    expect(screen.getByText("Gmail · Mail needs your attention.")).toBeTruthy();
    expect(screen.getByText(/re-add Gmail from Add a source if its sign-in changed/)).toBeTruthy();
    expect(screen.getByText(/If the source refused the sign-in/)).toBeTruthy();
    expect(screen.queryByText(/Postern does not know why/)).toBeNull();
    expect(screen.getByText("on hold")).toBeTruthy();
  });

  // Review B1: a failure the classification says is the person's (an API to enable), which the scheduler
  // still polls. MUTATION: the StateControls branch for it is dropped → the refusal sentence shows → red.
  it("a failure that is the person's while Postern still polls it asks them, and says the next try will not clear it", () => {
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
    expect(screen.getByText(/Postern can’t clear this by trying again\. Do what the message above says/)).toBeTruthy();
    expect(screen.getByText(/this does not clear until it is fixed as the message above says/)).toBeTruthy();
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
    // The standing consent control stays where it always is; the banner offers nothing of its own.
    expect(screen.getAllByRole("button", { name: "Reconnect at Plaid" })).toHaveLength(1);
    expect(screen.getByText(/if so, re-approve the bank with Reconnect at Plaid below\./)).toBeTruthy();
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
    expect(screen.getByText("Gmail · Mail is not syncing.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/Syncing is held until/)).toBeNull();
    expect(screen.queryByText(/re-add Gmail/i)).toBeNull();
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
    const note = screen.getByText(/^Postern does not know why\. It has not synced since/);
    expect(note.textContent).toMatch(/connect Gmail again from Add a source\./);
    expect(screen.queryByText(/Nothing to reconnect/)).toBeNull();
  });

  it("a connection retrying inside its bound is calm: no banner, its pill says Retrying", () => {
    h.detail = detail({ provider: "gmail", freshness: fresh("syncing", { error: failing({ message: "gmail: calendar server returned 503" }), alarm: false }) });
    h.all = [{ ...h.detail } as ConnectorStatus];
    renderDetail();
    expect(screen.queryByText(/needs your attention|is not syncing\./)).toBeNull();
    expect(screen.getByText("Retrying")).toBeTruthy();
    expect(screen.getByText(/gmail: calendar server returned 503 · .* — trying again/)).toBeTruthy();
  });
});
