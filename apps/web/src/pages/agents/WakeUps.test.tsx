// The Wake-ups section (design note §17): every state a person can meet, rendered by the real section over
// the real hooks, with the REST client stubbed at its edge. One property per block, with the mutation that
// turns it red written beside it. Every agent, origin and value below is invented.

import "../../api/test-dom"; // a jsdom global before React / testing-library load

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WakeUpRequest, WakeUpStream, WakeUps } from "../../api/types";

const M = vi.hoisted(() => ({
  listWakeUps: vi.fn(),
  pauseWakeUp: vi.fn(),
  resumeWakeUp: vi.fn(),
  removeWakeUp: vi.fn(),
  endWakeUpStream: vi.fn(),
}));
vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, api: { ...actual.api, ...M } };
});

import { RestError } from "../../api/client";
import { ToastProvider } from "../../kit";
import { WakeUpsSection } from "./WakeUps";
import {
  FAILURE_WORDS,
  resumedToast,
  NO_WAKE_UPS,
  REMOVE_BLAST,
  STREAMS_SCOPE,
  endStreamBlast,
  endedToast,
  WAKE_UPS_ACTIONS_NOTE,
  WAKE_UPS_HELP,
  detailLines,
  endsWords,
  intervalWords,
  noWakeUpsFor,
  removedToast,
  stateDetail,
  stateOf,
} from "./wakeUpModel";

const NOW = Date.now();
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const ahead = (ms: number) => new Date(NOW + ms).toISOString();
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

let n = 0;
function req(over: Partial<WakeUpRequest> = {}): WakeUpRequest {
  n += 1;
  return {
    id: `sub_invented${String(n).padStart(4, "0")}`,
    agentId: "study-helper",
    via: "key",
    delivery: { mode: "webhook", origin: "https://hooks.example.com" },
    arguments: { sectors: ["mail"], kinds: null, intervalSeconds: 60 },
    createdAt: at(2 * DAY),
    refreshedAt: null,
    expiresAt: ahead(6 * DAY),
    lastMatchAt: null,
    lastDeliveryAt: null,
    pausedAt: null,
    suspended: false,
    failing: null,
    ...over,
  };
}

function served(requests: WakeUpRequest[], streams: WakeUpStream[] = []): void {
  M.listWakeUps.mockResolvedValue({ requests, streams } satisfies WakeUps);
}

let m = 0;
function stream(over: Partial<WakeUpStream> = {}): WakeUpStream {
  m += 1;
  return {
    id: `str_invented${String(m).padStart(4, "0")}`,
    agentId: "study-helper",
    via: "key",
    arguments: { sectors: ["mail"], kinds: null, intervalSeconds: 60 },
    openedAt: at(4 * MIN),
    endsAt: ahead(56 * MIN + 30_000),
    lastMatchAt: null,
    lastWakeAt: null,
    wakeUps: 0,
    ...over,
  };
}

function LocationProbe(): JSX.Element {
  const l = useLocation();
  return <output data-testid="location">{`${l.pathname}${l.hash}`}</output>;
}

function ui(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={["/agents"]}>
          <Routes>
            <Route path="*" element={<>{node}<LocationProbe /></>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

/** The table's body rows (the first role=row is the header). */
const bodyRows = (): HTMLElement[] => screen.getAllByRole("row").slice(1);

beforeEach(() => {
  for (const f of Object.values(M)) f.mockReset();
  served([]);
});
afterEach(() => cleanup());

// ── The words, without a DOM ───────────────────────────────────────────────────────────────────────

describe("the words of a request (wakeUpModel)", () => {
  // Mutation: render seconds as they are ("every 60 s"), or drop the day unit.
  it("the interval in the unit a person reads", () => {
    expect(intervalWords(10)).toBe("at most one wake-up every 10 s");
    expect(intervalWords(60)).toBe("at most one wake-up every 1 min");
    expect(intervalWords(7200)).toBe("at most one wake-up every 2 h");
    expect(intervalWords(86_400)).toBe("at most one wake-up every 1 day");
    expect(intervalWords(90)).toBe("at most one wake-up every 90 s");
    expect(intervalWords("soon")).toBeNull();
  });

  // Mutation: drop the loop over unknown keys, or JSON.stringify a string.
  it("a key it does not know is shown as stored; a condition in words; nothing throws", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(
      detailLines({ sectors: ["finance"], kinds: ["appeared", "changed"], intervalSeconds: 600, object: "finance.transaction", where: { amount: { lt: -500 } }, future: [1, "two"], note: "plain text", nothing: null, weird: cyclic }),
    ).toEqual([
      "appeared, changed · at most one wake-up every 10 min",
      "finance.transaction where amount is below -500",
      'future: [1,"two"]',
      "note: plain text",
      "nothing: null",
      "weird: [object Object]",
    ]);
    expect(detailLines({})).toEqual(["every kind of change"]);
    expect(detailLines({ intervalSeconds: "x" })).toEqual(["every kind of change", 'intervalSeconds: x']);
  });

  // Mutation: print a condition as JSON, drop an operator's words, or fail on one this Console does not know.
  it("a condition (object and where, keys sorted, as the next step stores it) in plain words", () => {
    expect(
      detailLines({ sectors: ["mail"], kinds: null, intervalSeconds: 60, object: "mail", where: { from_address: { eq: "someone@example.com" }, received_at: { gte: "2026-01-01" } } })[1],
    ).toBe('mail where from_address is "someone@example.com" and received_at is at least "2026-01-01"');
    const words = (where: unknown) => detailLines({ object: "finance.transaction", where })[1];
    expect(words({ amount: { lt: -500 } })).toBe("finance.transaction where amount is below -500");
    expect(words({ amount: { gt: 10, lte: 99 } })).toBe("finance.transaction where amount is above 10 and amount is at most 99");
    expect(words({ category: { in: ["travel", "food"] } })).toBe('finance.transaction where category is one of ["travel","food"]');
    expect(words({ merchant: { contains: "air" } })).toBe('finance.transaction where merchant contains "air"');
    expect(words({ pending: { neq: true }, memo: null, note: { eq: null }, tag: { neq: null } })).toBe(
      "finance.transaction where pending is not true and memo is empty and note is empty and tag is not empty",
    );
    expect(words({ amount: { between: [1, 2] }, flag: false, odd: [1] })).toBe("finance.transaction where amount between [1,2] and flag is false and odd [1]");
    expect(words("not an object")).toBe("finance.transaction where not an object");
    expect(detailLines({ object: "mail" })[1]).toBe("every mail record");
    expect(detailLines({ where: { from_address: "a@example.com" } })[1]).toBe('where from_address is "a@example.com"');
  });

  // Mutation: put suspended or failing before paused (the person's own act must say so first).
  it("paused first, then suspended, then failing", () => {
    const failing = { category: "timeout" as const, since: at(2 * HOUR) };
    expect(stateOf(req({ pausedAt: at(MIN), suspended: true, failing }))).toBe("paused");
    expect(stateOf(req({ suspended: true, failing }))).toBe("suspended");
    expect(stateOf(req({ failing }))).toBe("failing");
    expect(stateOf(req())).toBe("delivering");
    expect(stateDetail(req({ failing }), new Date(NOW))).toBe(`${FAILURE_WORDS.timeout}, since 2h ago · tried again later`);
    expect(stateDetail(req({ suspended: true, failing: { category: null, since: at(DAY + HOUR) } }), new Date(NOW))).toBe(
      "its calls fail, since 1d1h ago · it resumes when the agent renews it",
    );
  });

  // Mutation: compare against a week, or never set `soon`.
  it("an end less than a day away is soon; further is not", () => {
    expect(endsWords(req({ expiresAt: ahead(5 * HOUR) }), new Date(NOW))).toEqual({ text: "ends in 5h unless the agent renews it", soon: true });
    expect(endsWords(req({ expiresAt: ahead(3 * DAY) }), new Date(NOW)).soon).toBe(false);
  });

  // Mutation: any of these words in the help, or the help losing one of its three facts.
  it("the help says what is true, to you, without the words this product never uses", () => {
    const all = [...WAKE_UPS_HELP, WAKE_UPS_ACTIONS_NOTE, STREAMS_SCOPE, REMOVE_BLAST, endStreamBlast({ via: "key" }), endStreamBlast({ via: "local" })].join(" ");
    expect(all).not.toMatch(/\b(simply|just|seamless(ly)?)\b/i);
    expect(all).toContain("It never carries their content");
    // What a wake-up carries is said whole, not as "only counts".
    expect(all).toContain("how many changes there are, of which kinds, in which sectors and record types, and when");
    expect(all).not.toMatch(/only counts/);
    // The pace is the agent's, and a failing address delays it.
    expect(all).toContain("at the pace the agent chose, from every ten seconds to once a day, and later while the agent’s address fails");
    // Remove TRIES to tell: an address may not answer.
    expect(all).toContain("tries to tell");
    expect(all).not.toMatch(/Remove ends the request now and tells the agent/);
    expect(all).toContain("it does not act");
    expect(all).toContain("It is not real time");
    expect(all).toContain("only what you allow");
    expect(all).toMatch(/\byou\b/i);
  });
});

// ── Every state, rendered ──────────────────────────────────────────────────────────────────────────

describe("WakeUpsSection — what the person sees", () => {
  // Mutation: render nothing for an empty list, or the agent sentence on the gate-wide view.
  it("no requests: one sentence, and still the streams note (an empty list is not 'no streams')", async () => {
    ui(<WakeUpsSection />);
    expect(await screen.findByText(NO_WAKE_UPS)).toBeTruthy();
    expect(screen.getByText(STREAMS_SCOPE)).toBeTruthy();
    expect(screen.queryByText(WAKE_UPS_ACTIONS_NOTE)).toBeNull();
    cleanup();
    ui(<WakeUpsSection agentId="study-helper" />);
    expect(await screen.findByText(noWakeUpsFor("study-helper"))).toBeTruthy();
    expect(M.listWakeUps).toHaveBeenLastCalledWith("study-helper");
  });

  // Mutation: show the agent column on an agent's page, or drop its link.
  it("a webhook request: the agent (linked), its sectors and kinds, the interval, and the ORIGIN", async () => {
    served([req({ arguments: { sectors: ["mail", "calendar"], kinds: ["appeared"], intervalSeconds: 600 }, lastMatchAt: at(3 * MIN), lastDeliveryAt: at(2 * MIN) })]);
    ui(<WakeUpsSection />);
    const [row] = await waitFor(() => {
      const r = bodyRows();
      expect(r).toHaveLength(1);
      return r;
    });
    const r = within(row);
    expect(r.getByRole("link", { name: "study-helper" }).getAttribute("href")).toBe("/agents/study-helper");
    expect(r.getByText("mail")).toBeTruthy();
    expect(r.getByText("calendar")).toBeTruthy();
    expect(r.getByText("appeared · at most one wake-up every 10 min")).toBeTruthy();
    expect(r.getByText("https://hooks.example.com")).toBeTruthy();
    expect(r.getByText("a call to this origin")).toBeTruthy();
    expect(r.getByText("matched 3m ago")).toBeTruthy();
    expect(r.getByText("delivered 2m ago")).toBeTruthy();
    expect(r.getByText("Delivering")).toBeTruthy();
    expect(r.getByText("calls are accepted")).toBeTruthy();
    expect(r.getByRole("button", { name: "Pause" })).toBeTruthy();
    expect(r.queryByRole("button", { name: "Resume" })).toBeNull();
    cleanup();
    ui(<WakeUpsSection agentId="study-helper" />);
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    expect(screen.queryByRole("link", { name: "study-helper" })).toBeNull();
    expect(screen.getByRole("link", { name: /every agent asked/ }).getAttribute("href")).toBe("/agents#wake-ups");
  });

  // Mutation: draw "every sector" for a named list, or chips for no list.
  it("a request that follows every sector it is granted says so in words", async () => {
    served([req({ arguments: { sectors: null, kinds: null, intervalSeconds: 10 } })]);
    ui(<WakeUpsSection />);
    expect(await screen.findByText("every sector it is granted")).toBeTruthy();
    expect(screen.getByText("every kind of change · at most one wake-up every 10 s")).toBeTruthy();
    expect(screen.getByText("no match yet")).toBeTruthy();
    expect(screen.getByText("nothing delivered yet")).toBeTruthy();
    expect(screen.getByText("no wake-up sent yet")).toBeTruthy();
  });

  // Mutation: drop the sign-in words.
  it("a request saved through a sign-in says so", async () => {
    served([req({ via: "sign-in" })]);
    ui(<WakeUpsSection />);
    expect(await screen.findByText("a call to this origin · saved through a sign-in")).toBeTruthy();
  });

  // Mutation: the dot for failing drawn as delivering, or the category's words dropped.
  it("failing: the category in words and since when; the dot says it", async () => {
    served([req({ failing: { category: "http_5xx", since: at(2 * HOUR) } })]);
    const { container } = ui(<WakeUpsSection />);
    expect(await screen.findByText("Failing")).toBeTruthy();
    expect(screen.getByText(`${FAILURE_WORDS.http_5xx}, since 2h ago · tried again later`)).toBeTruthy();
    expect(container.querySelector('[data-state="failing"]')).not.toBeNull();
  });

  // Mutation: offer Resume for a suspended request (a resume cannot confirm its address again).
  it("suspended: since when, that the agent's renewal resumes it, and no Resume to press", async () => {
    served([req({ suspended: true, failing: { category: "timeout", since: at(DAY + 2 * HOUR) } })]);
    const { container } = ui(<WakeUpsSection />);
    expect(await screen.findByText("Suspended")).toBeTruthy();
    expect(screen.getByText(`${FAILURE_WORDS.timeout}, since 1d2h ago · it resumes when the agent renews it`)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    expect(container.querySelector('[data-state="suspended"]')).not.toBeNull();
  });

  // Mutation: call pauseWakeUp from the Resume button, or forget to re-read the list.
  it("paused: by you, since when; Resume resumes this request and the list is read again", async () => {
    const r = req({ pausedAt: at(3 * MIN) });
    served([r]);
    M.resumeWakeUp.mockResolvedValue({ ...r, pausedAt: null });
    ui(<WakeUpsSection />);
    expect(await screen.findByText("Paused")).toBeTruthy();
    expect(screen.getByText("by you, 3m ago")).toBeTruthy();
    const calls = M.listWakeUps.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(M.resumeWakeUp).toHaveBeenCalledWith(r.id));
    expect(M.pauseWakeUp).not.toHaveBeenCalled();
    expect(await screen.findByText("Resumed. study-helper is told about what matched while it was paused.")).toBeTruthy();
    await waitFor(() => expect(M.listWakeUps.mock.calls.length).toBeGreaterThan(calls));
  });

  // Mutation: the one resume toast for both (a suspended request is NOT told anything on resume).
  it("resuming a request that is paused and suspended says it stays suspended until the agent renews it", async () => {
    const r = req({ pausedAt: at(3 * MIN), suspended: true, failing: { category: "timeout", since: at(DAY + HOUR) } });
    served([r]);
    M.resumeWakeUp.mockResolvedValue({ ...r, pausedAt: null });
    ui(<WakeUpsSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    expect(await screen.findByText("Resumed. It stays suspended until study-helper renews it.")).toBeTruthy();
    expect(screen.queryByText(/is told about what matched while it was paused/)).toBeNull();
    expect(resumedToast({ agentId: "study-helper", suspended: false })).toBe("Resumed. study-helper is told about what matched while it was paused.");
  });

  // Mutation: render the origin as a link, or as markup (it is a value the agent chose).
  it("the origin and the arguments are text: no link, no markup, whatever they hold", async () => {
    const html = `<img src=x onerror="window.__wake=1"><a href="javascript:window.__wake=2">x</a>`;
    served([req({ delivery: { mode: "webhook", origin: `javascript:void(0)//${html}` }, arguments: { sectors: ["mail"], object: html, where: { [html]: { eq: html } } } })]);
    const { container } = ui(<WakeUpsSection />);
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    expect(container.querySelector("img, script, iframe")).toBeNull();
    const links = Array.from(container.querySelectorAll("a")).map((a) => a.getAttribute("href") ?? "");
    expect(links.filter((h) => !h.startsWith("/agents"))).toEqual([]);
    expect(within(bodyRows()[0]).getByText(`javascript:void(0)//${html}`).tagName).not.toBe("A");
    expect(container.textContent).toContain(`${html} where ${html} is ${JSON.stringify(html)}`);
    expect((window as unknown as { __wake?: number }).__wake).toBeUndefined();
  });

  // Mutation: pause another row's id, or show success on a refusal.
  it("Pause pauses that request; a refusal is said, with the gateway's words", async () => {
    const a = req({ agentId: "trip-planner" });
    const b = req({ agentId: "study-helper" });
    served([a, b]);
    M.pauseWakeUp.mockRejectedValueOnce(new RestError(404, "no such saved request: it may have ended or been removed", {}));
    ui(<WakeUpsSection />);
    await waitFor(() => expect(bodyRows()).toHaveLength(2));
    fireEvent.click(within(bodyRows()[1]).getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(M.pauseWakeUp).toHaveBeenCalledWith(b.id));
    expect(await screen.findByText("Not paused — no such saved request: it may have ended or been removed")).toBeTruthy();
  });

  // Mutation: remove without the ConfirmBar, or remove another id.
  it("Remove goes through the one ConfirmBar, removes that request, and says the gate tries to tell the agent", async () => {
    const r = req({ agentId: "trip-planner", delivery: { mode: "webhook", origin: "https://b.hooks.example.com:8443" } });
    served([req(), r]);
    M.removeWakeUp.mockResolvedValue({ removed: true });
    ui(<WakeUpsSection />);
    await waitFor(() => expect(bodyRows()).toHaveLength(2));
    fireEvent.click(within(bodyRows()[1]).getByRole("button", { name: "Remove" }));
    expect(M.removeWakeUp).not.toHaveBeenCalled(); // nothing before the confirm
    const dialog = screen.getByRole("dialog", { name: "Remove a wake-up request of trip-planner" });
    expect(within(dialog).getByText("Remove trip-planner's request to be called at https://b.hooks.example.com:8443?")).toBeTruthy();
    expect(within(dialog).getByText(REMOVE_BLAST)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove the request" }));
    await waitFor(() => expect(M.removeWakeUp).toHaveBeenCalledWith(r.id));
    expect(await screen.findByText(removedToast("trip-planner"))).toBeTruthy();
    expect(removedToast("trip-planner")).toBe("Removed. trip-planner gets no more wake-ups from this request; your gate tries to tell it that the request ended.");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("Cancel removes nothing; a confirm removes", async () => {
    const r = req();
    served([r]);
    M.removeWakeUp.mockResolvedValue({ removed: true });
    ui(<WakeUpsSection />);
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /cancel/i }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(M.removeWakeUp).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove the request" }));
    expect(await screen.findByText(removedToast("study-helper"))).toBeTruthy();
  });

  // Mutation: drop `data-soon`, or set it for every request.
  it("an end less than a day away is said in ink; a far one is not", async () => {
    served([req({ expiresAt: ahead(5 * HOUR + 30_000) }), req({ expiresAt: ahead(6 * DAY) })]);
    ui(<WakeUpsSection />);
    const soon = await screen.findByText("ends in 5h unless the agent renews it");
    expect(soon.hasAttribute("data-soon")).toBe(true);
    expect(screen.getByText(/ends in 5d23h|ends in 6d/).hasAttribute("data-soon")).toBe(false);
  });

  // Mutation: drop the unknown key, or let a strange value throw out of the render.
  it("a key in the arguments this Console does not know is shown as it is stored", async () => {
    served([req({ arguments: { sectors: ["finance", "garden"], intervalSeconds: 60, object: "finance.transaction", where: { amount: { lt: -500 } }, future: { anything: [1, "two"] } } })]);
    ui(<WakeUpsSection />);
    expect(await screen.findByText("finance.transaction where amount is below -500")).toBeTruthy();
    expect(screen.getByText('future: {"anything":[1,"two"]}')).toBeTruthy();
    expect(screen.getByText("garden")).toBeTruthy(); // a sector name this Console has no chip for
    expect(screen.getByText("finance")).toBeTruthy();
  });

  // Mutation: truncate the origin (it is the one fact of where the calls go), or let it widen the page.
  it("a long origin is shown whole, in a cell that wraps", async () => {
    const long = `https://${"a-very-long-invented-label.".repeat(8)}hooks.example.com:65535`;
    served([req({ delivery: { mode: "webhook", origin: long } })]);
    ui(<WakeUpsSection />);
    const cell = await screen.findByText(long);
    expect(cell.textContent).toBe(long);
    expect(cell.className).toMatch(/origin/);
  });

  // Mutation: key rows by agent (two rows of one agent collide), or cap the list.
  it("fifty requests: fifty rows, each with its own actions, each its own row to React", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const many = Array.from({ length: 50 }, (_, i) => req({ agentId: `agent-${String(i % 7).padStart(2, "0")}`, delivery: { mode: "webhook", origin: `https://h${i}.hooks.example.com` } }));
    served(many);
    M.pauseWakeUp.mockResolvedValue(many[49]);
    ui(<WakeUpsSection />);
    await waitFor(() => expect(bodyRows()).toHaveLength(50));
    expect(screen.getAllByRole("button", { name: "Remove" })).toHaveLength(50);
    expect(screen.getByText("https://h49.hooks.example.com")).toBeTruthy();
    fireEvent.click(within(bodyRows()[49]).getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(M.pauseWakeUp).toHaveBeenCalledWith(many[49].id));
    // Seven agents share fifty rows: a row is keyed by its request, never by its agent.
    expect(errors.mock.calls.map((c) => String(c[0])).filter((m) => /same key/i.test(m))).toEqual([]);
    errors.mockRestore();
  });

  // Mutation: render an empty list (or "no agent asked") when the read failed.
  it("a failed read is said, with a retry, and never as 'no agent asked'", async () => {
    M.listWakeUps.mockRejectedValue(new Error("Failed to fetch"));
    ui(<WakeUpsSection />);
    expect(await screen.findByText("Couldn't load the wake-ups — Failed to fetch")).toBeTruthy();
    expect(screen.queryByText(NO_WAKE_UPS)).toBeNull();
    served([req()]);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
  });

  // Mutations: claim the list is every stream; drop the other-process sentence; say revoking ends it "at once".
  it("the sentence about streams claims only what this process can know, and says what to do for the rest", () => {
    expect(STREAMS_SCOPE).toBe(
      "Open streams are shown only when this gateway process holds them. A stream that another Postern process holds is not shown here: one an agent started over stdio, or one held by a second server. Revoking the agent’s key ends such a stream within five seconds. A stream over stdio has no key: it ends when the agent closes it, when that process stops, or after an hour.",
    );
    expect(STREAMS_SCOPE).not.toMatch(/every (open )?stream|all (open )?streams/i);
    expect(endStreamBlast({ via: "key" })).toMatch(/It can open a new one: to stop it for good, revoke its key or take the sector away\.$/);
    expect(endStreamBlast({ via: "local" })).toMatch(/over stdio there is no key to revoke/);
  });

  // Mutations: draw a stream as a request (Pause, Remove, an origin), or link the operator to an agent page.
  it("an open stream: held open by the agent, through its key; Open since when, and when it ends at the latest; End only", async () => {
    served([], [stream({ lastMatchAt: at(2 * MIN), lastWakeAt: at(MIN), wakeUps: 3 })]);
    ui(<WakeUpsSection />);
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    const r = within(bodyRows()[0]);
    expect(r.getByRole("link", { name: "study-helper" }).getAttribute("href")).toBe("/agents/study-helper");
    expect(r.getByText("a stream it holds open")).toBeTruthy();
    expect(r.getByText("through its key")).toBeTruthy();
    expect(r.getByText("matched 2m ago")).toBeTruthy();
    expect(r.getByText("woken 1m ago")).toBeTruthy();
    expect(r.getByText("Open")).toBeTruthy();
    expect(r.getByText("opened 4m ago")).toBeTruthy();
    expect(r.getByText("ends in 56m at the latest; the agent may open it again")).toBeTruthy();
    expect(r.getByRole("button", { name: "End" })).toBeTruthy();
    expect(r.queryByRole("button", { name: "Pause" })).toBeNull();
    expect(r.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.getByText(STREAMS_SCOPE)).toBeTruthy();
    expect(screen.queryByText(NO_WAKE_UPS)).toBeNull();
  });

  // Mutation: show a stream's condition as JSON, or drop it.
  it("a stream with a condition says it in words, as a request does", async () => {
    served([], [stream({ arguments: { sectors: ["mail"], kinds: ["appeared"], intervalSeconds: 10, object: "mail", where: { from_address: { eq: "sender@example.com" } } } })]);
    ui(<WakeUpsSection />);
    expect(await screen.findByText('mail where from_address is "sender@example.com"')).toBeTruthy();
    expect(screen.getByText("appeared · at most one wake-up every 10 s")).toBeTruthy();
  });

  // Mutation: link "operator" to an agent page, or offer revoking a key that does not exist.
  it("a stream over stdio: the operator, as text, with no key to revoke", async () => {
    served([], [stream({ agentId: "operator", via: "local" })]);
    ui(<WakeUpsSection />);
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    const r = within(bodyRows()[0]);
    expect(r.queryByRole("link", { name: "operator" })).toBeNull();
    expect(r.getByText("over stdio")).toBeTruthy();
    expect(r.getByText("over stdio, as the operator · no key")).toBeTruthy();
    fireEvent.click(r.getByRole("button", { name: "End" }));
    expect(within(screen.getByRole("dialog")).getByText(endStreamBlast({ via: "local" }))).toBeTruthy();
  });

  // Mutations: end without the confirm, end another stream's id, or report success on a 404.
  it("End goes through the one ConfirmBar and ends that stream; one already ended answers the gateway's words", async () => {
    const a = stream({ agentId: "trip-planner" });
    const b = stream({ agentId: "study-helper" });
    served([req()], [a, b]);
    M.endWakeUpStream.mockResolvedValueOnce({ ended: true });
    ui(<WakeUpsSection />);
    await waitFor(() => expect(bodyRows()).toHaveLength(3));
    fireEvent.click(within(bodyRows()[2]).getByRole("button", { name: "End" }));
    expect(M.endWakeUpStream).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "End an open stream of study-helper" });
    expect(within(dialog).getByText("End study-helper's open stream?")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(M.endWakeUpStream).not.toHaveBeenCalled();
    fireEvent.click(within(bodyRows()[2]).getByRole("button", { name: "End" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "End the stream" }));
    await waitFor(() => expect(M.endWakeUpStream).toHaveBeenCalledWith(b.id));
    expect(await screen.findByText(endedToast("study-helper"))).toBeTruthy();
    // Ended elsewhere meanwhile: the gateway's one 404, said, and the list read again.
    M.endWakeUpStream.mockRejectedValueOnce(new RestError(404, "no such open stream here: it may have ended", {}));
    const calls = M.listWakeUps.mock.calls.length;
    fireEvent.click(within(bodyRows()[1]).getByRole("button", { name: "End" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "End the stream" }));
    expect(await screen.findByText("Not ended — no such open stream here: it may have ended")).toBeTruthy();
    await waitFor(() => expect(M.listWakeUps.mock.calls.length).toBeGreaterThan(calls));
    expect(screen.queryByText(endedToast("trip-planner"))).toBeNull();
  });

  // Mutation: render a stream's agent or arguments as markup.
  it("a stream's agent and arguments are text, whatever they hold", async () => {
    const html = `<img src=x onerror="window.__wakeStream=1">`;
    served([], [stream({ agentId: html, arguments: { sectors: [html], object: html, where: { [html]: html } } })]);
    const { container } = ui(<WakeUpsSection />);
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain(html);
    expect((window as unknown as { __wakeStream?: number }).__wakeStream).toBeUndefined();
  });

  // Mutation: print the help only on one of the two views.
  it("the help and the actions note, on both views", async () => {
    served([req()]);
    ui(<WakeUpsSection agentId="study-helper" />);
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    for (const line of WAKE_UPS_HELP) expect(screen.getByText(line)).toBeTruthy();
    expect(screen.getByText(WAKE_UPS_ACTIONS_NOTE)).toBeTruthy();
  });
});

describe("a request or a stream about the health of its connections (connections.health)", () => {
  // MUTATION: read a health request's arguments as a changes request's (kinds, conditions) → red.
  it("says what it asks for: the health of its connections, its sectors or every sector, and its interval; never kinds or a condition", async () => {
    expect(detailLines({ sectors: null, intervalSeconds: 60 }, "connections.health")).toEqual(["at most one wake-up every 1 min"]);
    expect(detailLines({ sectors: ["mail"], intervalSeconds: 10, window: 5 }, "connections.health")).toEqual(["at most one wake-up every 10 s", "window: 5"]);
    expect(detailLines({ sectors: null, intervalSeconds: 60 }, "changes.matched")).toEqual(["every kind of change · at most one wake-up every 1 min"]);
    served(
      [req({ name: "connections.health", arguments: { sectors: null, intervalSeconds: 60 } })],
      [stream({ name: "connections.health", arguments: { sectors: ["mail"], intervalSeconds: 10 } })],
    );
    ui(<WakeUpsSection />);
    expect(await screen.findAllByText("the health of its connections")).toHaveLength(2);
    expect(screen.getByText("every sector it is granted")).toBeTruthy();
    expect(screen.getByText("at most one wake-up every 1 min")).toBeTruthy();
    expect(screen.getByText("at most one wake-up every 10 s")).toBeTruthy();
    expect(screen.queryByText(/every kind of change/)).toBeNull();
  });

  // MUTATION: a health request resumed with the changes request's sentence → red.
  it("a resume says exactly what is told: once for each connection, the health that changed while it was paused", () => {
    expect(resumedToast({ agentId: "study-helper", suspended: false, name: "connections.health" })).toBe(
      "Resumed. study-helper is told, once for each connection, the health that changed while it was paused.",
    );
    expect(resumedToast({ agentId: "study-helper", suspended: false, name: "changes.matched" })).toBe("Resumed. study-helper is told about what matched while it was paused.");
    expect(resumedToast({ agentId: "study-helper", suspended: true, name: "connections.health" })).toBe("Resumed. It stays suspended until study-helper renews it.");
  });

  // MUTATION: drop the health paragraph, or keep the gloss about counts and kinds → red.
  it("the section's words: the help tells what a health wake-up carries and never carries; the gloss and the empty lists name no counts", async () => {
    expect(WAKE_UPS_HELP).toContain(
      "An agent can also ask to be told when one of your sources stops delivering, needs you, or delivers again. That wake-up names the connection and one word for its state. It never carries the source’s name, the account or the error.",
    );
    expect(NO_WAKE_UPS).toBe("No agent has asked to be told about a change or about a source’s health.");
    expect(noWakeUpsFor("study-helper")).toBe("study-helper has not asked to be told about a change or about a source’s health.");
    served([]);
    ui(<WakeUpsSection />);
    expect(await screen.findByText(NO_WAKE_UPS)).toBeTruthy();
    expect(screen.getByText("never the content")).toBeTruthy();
    expect(screen.queryByText(/counts and kinds/)).toBeNull();
  });
});
