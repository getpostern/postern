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
  NOT_ALLOWED_WORDS,
  refusedAttemptWords,
  resumedToast,
  HOW_WAKE_UPS_WORK,
  NO_WAKE_UPS,
  PAUSE_RESUME,
  REMOVE_BLAST,
  STREAMS_SCOPE,
  STREAMS_WHY,
  endStreamBlast,
  endedToast,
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

/** Words and sentences, counted the way the plan counts them (a-console-that-says-less, cut list §3). */
const wordsOf = (s: string): number => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
const sentencesOf = (s: string): string[] => s.split(/(?<=[.!?])\s+/);

/** The section's one fold, by its own name. */
const howButton = (): HTMLElement => screen.getByRole("button", { name: "How wake-ups work" });
const noteOf = (button: HTMLElement): HTMLElement => document.getElementById(button.getAttribute("aria-controls") ?? "") as HTMLElement;
/** A line that starts with `text`: the empty and scope lines carry a fold after their words, so an exact match would
 *  never find them, and a `queryByText(text)` that is null would pass whether the line is there or not. */
const lineStarting =
  (text: string) =>
  (_: string, el: Element | null): boolean =>
    el?.tagName === "P" && (el.textContent ?? "").startsWith(text);

beforeEach(() => {
  for (const f of Object.values(M)) f.mockReset();
  served([]);
});
afterEach(() => cleanup());

// ── The words, without a DOM ───────────────────────────────────────────────────────────────────────

describe("the words of a request (wakeUpModel)", () => {
  // Mutation: render seconds as they are ("every 60 s"), or drop the day unit.
  it("the interval in the unit a person reads", () => {
    expect(intervalWords(10)).toBe("every 10 s at most");
    expect(intervalWords(60)).toBe("every 1 min at most");
    expect(intervalWords(7200)).toBe("every 2 h at most");
    expect(intervalWords(86_400)).toBe("every 1 day at most");
    expect(intervalWords(90)).toBe("every 90 s at most");
    expect(intervalWords("soon")).toBeNull();
  });

  // Mutation: drop the loop over unknown keys, or JSON.stringify a string.
  it("a key it does not know is shown as stored; a condition in words; nothing throws", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(
      detailLines({ sectors: ["finance"], kinds: ["appeared", "changed"], intervalSeconds: 600, object: "finance.transaction", where: { amount: { lt: -500 } }, future: [1, "two"], note: "plain text", nothing: null, weird: cyclic }),
    ).toEqual([
      "appeared, changed · every 10 min at most",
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
  it("paused first, then not allowed, then suspended, then failing", () => {
    const failing = { category: "timeout" as const, since: at(2 * HOUR) };
    expect(stateOf(req({ pausedAt: at(MIN), suspended: true, failing }))).toBe("paused");
    expect(stateOf(req({ suspended: true, failing }))).toBe("suspended");
    expect(stateOf(req({ failing }))).toBe("failing");
    expect(stateOf(req({ failing: { ...failing, notAllowed: "not_listed" } }))).toBe("not_allowed");
    expect(stateOf(req({ suspended: true, failing: { ...failing, notAllowed: "never" } }))).toBe("not_allowed");
    expect(stateOf(req())).toBe("delivering");
    expect(stateDetail(req({ failing }), new Date(NOW))).toBe(`${FAILURE_WORDS.timeout}, since 2h ago · tried again later`);
    expect(stateDetail(req({ suspended: true, failing: { category: null, since: at(DAY + HOUR) } }), new Date(NOW))).toBe(
      "its calls fail, since 1d1h ago · until the agent renews it",
    );
    // A healthy request has no line to say: its last delivery is in the Last column.
    expect(stateDetail(req({ lastDeliveryAt: at(MIN) }), new Date(NOW))).toBeNull();
  });

  // Mutation: compare against a week, or never set `soon`.
  it("an end less than a day away is soon; further is not", () => {
    expect(endsWords(req({ expiresAt: ahead(5 * HOUR) }), new Date(NOW))).toEqual({ text: "ends in 5h unless renewed", soon: true });
    expect(endsWords(req({ expiresAt: ahead(3 * DAY) }), new Date(NOW)).soon).toBe(false);
  });

  // Mutations, each RED here: drop the health sentence (or "the account"); say "only counts"; claim real time;
  // let Remove promise that the agent is told; drop "only what you allow"; a word from the banned list.
  it("the fold and the confirms say what is true, to you, without the words this product never uses", () => {
    const all = [HOW_WAKE_UPS_WORK, STREAMS_SCOPE, STREAMS_WHY, REMOVE_BLAST, endStreamBlast({ via: "key" }), endStreamBlast({ via: "local" })].join(" ");
    expect(all).not.toMatch(/\b(simply|just|seamless(ly)?)\b/i);
    // What a wake-up carries: counts and a position (its content never: the section gloss says so).
    expect(HOW_WAKE_UPS_WORK).toContain("counts and a position");
    expect(all).not.toMatch(/only counts/);
    // The pace is the agent's, and a change is seen only when a source syncs: nothing claims real time.
    expect(HOW_WAKE_UPS_WORK).toContain("Wake-ups go after a sync, at the agent’s pace: 10 s to a day.");
    // …and later while the agent's address fails: docs/SETUP.md §6 does not say it, so the fold must.
    expect(HOW_WAKE_UPS_WORK).toContain("A failing address is retried later.");
    expect(all).not.toMatch(/real[- ]?time|instant/i);
    // The health wake-up's limit, word for word (truth 2 of the cut list's section 5).
    expect(HOW_WAKE_UPS_WORK).toContain("A health wake-up names the connection and one state word. It never carries the source’s name, the account or the error.");
    expect(HOW_WAKE_UPS_WORK).toContain("only what you allow");
    // Remove TRIES to tell: an address may not answer.
    expect(REMOVE_BLAST).toContain("tries to tell");
    expect(all).not.toMatch(/Remove ends the request now and tells the agent/);
    expect(all).toMatch(/\byou\b/i);
  });

  // Mutation: grow either fold by one sentence of the old help, or join two of its sentences → RED. A fold is
  // at most 60 words with no sentence over 14 (the cut list's rules 2 and 4); past that it is a page again.
  it("each fold is a footnote, not a page: at most 60 words, no sentence over 14", () => {
    for (const fold of [HOW_WAKE_UPS_WORK, STREAMS_WHY]) {
      expect(wordsOf(fold)).toBeLessThanOrEqual(60);
      for (const s of sentencesOf(fold)) expect(wordsOf(s), s).toBeLessThanOrEqual(14);
    }
    for (const line of [NO_WAKE_UPS, noWakeUpsFor("study-helper"), STREAMS_SCOPE]) expect(wordsOf(line), line).toBeLessThanOrEqual(14);
  });
});

// ── Every state, rendered ──────────────────────────────────────────────────────────────────────────

describe("WakeUpsSection — what the person sees", () => {
  // Mutations, each RED: render the table (its column heads) over an empty list; drop the scope from the empty
  // line (an empty list is not "no streams": another process's are not listed); show the agent sentence on the
  // gate-wide view; drop the fold.
  it("no requests: one line, scoped to this process, and the one fold; no table of column heads", async () => {
    ui(<WakeUpsSection />);
    const line = await screen.findByText(lineStarting(NO_WAKE_UPS));
    expect(NO_WAKE_UPS).toMatch(/in this gateway process/);
    expect(screen.queryAllByRole("row")).toHaveLength(0);
    // The line's own Why? says which streams it cannot see; the scope line is not drawn a second time.
    const why = within(line).getByRole("button", { name: "Why? which streams are listed" });
    expect(noteOf(why).textContent).toBe(STREAMS_WHY);
    expect(screen.queryByText(lineStarting(STREAMS_SCOPE))).toBeNull();
    expect(howButton()).toBeTruthy();
    cleanup();
    ui(<WakeUpsSection agentId="study-helper" />);
    expect(await screen.findByText(lineStarting(noWakeUpsFor("study-helper")))).toBeTruthy();
    expect(screen.queryByText(lineStarting(NO_WAKE_UPS))).toBeNull();
    expect(M.listWakeUps).toHaveBeenLastCalledWith("study-helper");
  });

  // Mutations, each RED: start the fold open; render the help as visible paragraphs; let it hold other text.
  it("How wake-ups work is closed on load and opens to the help, on both views", async () => {
    for (const node of [<WakeUpsSection key="gate" />, <WakeUpsSection key="agent" agentId="study-helper" />]) {
      served([req()]);
      ui(node);
      await waitFor(() => expect(bodyRows()).toHaveLength(1));
      const button = howButton();
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(noteOf(button).hidden).toBe(true);
      fireEvent.click(button);
      expect(button.getAttribute("aria-expanded")).toBe("true");
      expect(noteOf(button).hidden).toBe(false);
      expect(noteOf(button).textContent).toBe(HOW_WAKE_UPS_WORK);
      cleanup();
    }
  });

  // Mutation: draw the scope line on one agent's page too (the help drawn again), or drop it from the whole gate's.
  it("one agent's page draws its list and the fold only; the whole gate's list also says which streams it lists", async () => {
    served([req()]);
    ui(<WakeUpsSection agentId="study-helper" />);
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    expect(screen.queryByText(lineStarting(STREAMS_SCOPE))).toBeNull();
    expect(screen.getAllByRole("button", { name: /^(Why\?|How wake-ups work)/ }).map((b) => b.textContent)).toEqual(["How wake-ups work"]);
    cleanup();
    served([req()]);
    ui(<WakeUpsSection />);
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    const scope = screen.getByText(lineStarting(STREAMS_SCOPE));
    expect(noteOf(within(scope).getByRole("button", { name: "Why? which streams are listed" })).textContent).toBe(STREAMS_WHY);
  });

  // Fix round F3: what Pause and Resume do was said only in the toast after the act. MUTATION: drop the
  // PAUSE_RESUME line from WakeUps.tsx → RED; draw it over a list with no request (only a stream, which has
  // no Pause) → RED on the last assertion.
  it("under a list with a request, one visible line says what Pause keeps and what Resume tells", async () => {
    for (const node of [<WakeUpsSection key="gate" />, <WakeUpsSection key="agent" agentId="study-helper" />]) {
      served([req()]);
      ui(node);
      await waitFor(() => expect(bodyRows()).toHaveLength(1));
      expect(screen.getByText(PAUSE_RESUME)).toBeTruthy();
      cleanup();
    }
    expect(PAUSE_RESUME).toMatch(/^Pause keeps the request\./);
    expect(PAUSE_RESUME).toMatch(/Resume tells the agent what matched meanwhile/);
    expect(PAUSE_RESUME).toMatch(/health changes it missed/);
    for (const s of sentencesOf(PAUSE_RESUME)) expect(wordsOf(s), s).toBeLessThanOrEqual(14);
    expect(sentencesOf(PAUSE_RESUME)).toHaveLength(2);

    served([], [stream()]);
    ui(<WakeUpsSection />);
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    expect(screen.queryByText(PAUSE_RESUME)).toBeNull();
  });

  // Mutation: restore a healthy word ("Delivering", "calls are accepted") or its dot → RED. A healthy request
  // shows its last delivery time; only a state that needs the person's eye gets a word (the cut list's ruling).
  it("a healthy request shows its last delivery time and no healthy word; a failing one says so", async () => {
    served([req({ lastDeliveryAt: at(2 * MIN) }), req({ agentId: "trip-planner", failing: { category: "timeout", since: at(HOUR) } })]);
    ui(<WakeUpsSection />);
    await waitFor(() => expect(bodyRows()).toHaveLength(2));
    const healthy = within(bodyRows()[0]);
    expect(healthy.getByText("delivered 2m ago")).toBeTruthy();
    expect(healthy.queryByText(/Delivering|calls are accepted|no wake-up sent yet/)).toBeNull();
    expect(bodyRows()[0].querySelector("[data-state]")).toBeNull();
    const failing = within(bodyRows()[1]);
    expect(failing.getByText("Failing")).toBeTruthy();
    expect(bodyRows()[1].querySelector('[data-state="failing"]')).not.toBeNull();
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
    expect(r.getByText("appeared · every 10 min at most")).toBeTruthy();
    expect(r.getByText("https://hooks.example.com")).toBeTruthy();
    // The column head says "Delivered by"; the origin needs no sentence under it.
    expect(r.queryByText(/a call to this origin/)).toBeNull();
    expect(r.getByText("matched 3m ago")).toBeTruthy();
    expect(r.getByText("delivered 2m ago")).toBeTruthy();
    expect(r.getByRole("button", { name: "Pause" })).toBeTruthy();
    expect(r.queryByRole("button", { name: "Resume" })).toBeNull();
    cleanup();
    ui(<WakeUpsSection agentId="study-helper" />);
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    expect(screen.queryByRole("link", { name: "study-helper" })).toBeNull();
    expect(screen.getByRole("link", { name: "All wake-ups →" }).getAttribute("href")).toBe("/agents#wake-ups");
  });

  // Mutation: draw "every sector" for a named list, or chips for no list.
  it("a request that follows every sector it is granted says so in words", async () => {
    served([req({ arguments: { sectors: null, kinds: null, intervalSeconds: 10 } })]);
    ui(<WakeUpsSection />);
    expect(await screen.findByText("every sector it is granted")).toBeTruthy();
    expect(screen.getByText("every kind of change · every 10 s at most")).toBeTruthy();
    expect(screen.getByText("no match yet")).toBeTruthy();
    expect(screen.getByText("nothing delivered yet")).toBeTruthy();
  });

  // Mutation: drop the sign-in words.
  it("a request saved through a sign-in says so", async () => {
    served([req({ via: "sign-in" })]);
    ui(<WakeUpsSection />);
    expect(await screen.findByText("saved through a sign-in")).toBeTruthy();
  });

  // Mutation: the dot for failing drawn as delivering, or the category's words dropped.
  it("failing: the category in words and since when; the dot says it", async () => {
    served([req({ failing: { category: "http_5xx", since: at(2 * HOUR) } })]);
    const { container } = ui(<WakeUpsSection />);
    expect(await screen.findByText("Failing")).toBeTruthy();
    expect(screen.getByText(`${FAILURE_WORDS.http_5xx}, since 2h ago · tried again later`)).toBeTruthy();
    expect(container.querySelector('[data-state="failing"]')).not.toBeNull();
  });

  // The gate's own address rules refused the calls: the person is told so, and what to do, never "the address
  // refused the connection". MUTATION: rank not allowed below failing, or show the category's words for it →
  // RED; drop the action → RED.
  it("not allowed by the rules: its own word and dot, why, and what the person can do", async () => {
    served([
      req({ agentId: "agent-one", failing: { category: "connection_refused", since: at(2 * HOUR), notAllowed: "not_listed" } }),
      req({ agentId: "agent-two", failing: { category: "connection_refused", since: at(3 * HOUR), notAllowed: "never" } }),
    ]);
    const { container } = ui(<WakeUpsSection />);
    expect(await screen.findAllByText("Not allowed")).toHaveLength(2);
    expect(screen.getByText(`${NOT_ALLOWED_WORDS.not_listed.why}, since 2h ago · ${NOT_ALLOWED_WORDS.not_listed.act}`)).toBeTruthy();
    expect(screen.getByText(`${NOT_ALLOWED_WORDS.never.why}, since 3h ago · ${NOT_ALLOWED_WORDS.never.act}`)).toBeTruthy();
    expect(screen.queryByText(new RegExp(FAILURE_WORDS.connection_refused))).toBeNull();
    expect(container.querySelectorAll('[data-state="not_allowed"]')).toHaveLength(2);
    // Suspended by a day of refusals by rule: still Not allowed, with the cause and the act that helps, never
    // "until the agent renews it" (a renewal cannot pass a refusal by rule; listing the origin lifts it at once).
    // MUTATION: rank a suspension above not allowed → RED.
    for (const w of ["not_listed", "never"] as const) {
      const r = req({ suspended: true, failing: { category: "connection_refused", since: at(DAY + HOUR), notAllowed: w } });
      expect(stateOf(r)).toBe("not_allowed");
      expect(stateDetail(r, new Date(NOW))).toBe(`${NOT_ALLOWED_WORDS[w].why}, since 1d1h ago · ${NOT_ALLOWED_WORDS[w].act}`);
      // Paused by the person, the act is still said.
      expect(stateDetail({ ...r, pausedAt: at(MIN) }, new Date(NOW))).toBe(`by you, 1m ago · also not allowed: ${NOT_ALLOWED_WORDS[w].act}`);
    }
    // A gateway that sends no word: failing, as before.
    expect(stateOf(req({ failing: { category: "connection_refused", since: at(HOUR) } }))).toBe("failing");
    // Each half of the line is short, as the line's other parts are.
    for (const w of Object.values(NOT_ALLOWED_WORDS)) for (const part of [w.why, w.act]) expect(part.split(/\s+/).length, part).toBeLessThanOrEqual(9);
  });

  // An agent asked to be told at an address the rules refused, and nothing was saved: the person sees who, where,
  // when, why and what helps. MUTATION: do not draw the attempts → RED; one set of words for every case → RED.
  it("a refused first attempt: who asked, where and when, why, and what helps; nothing when there is none", async () => {
    M.listWakeUps.mockResolvedValue({
      requests: [],
      streams: [],
      refusedAttempts: [
        { agentId: "agent-one", origin: "https://agent.hooks.example.com", refused: "not_listed", at: at(5 * MIN), listedNow: false },
        { agentId: "agent-two", origin: "https://other.hooks.example.com", refused: "never", at: at(HOUR), listedNow: false },
        { agentId: "agent-three", origin: "https://listed.hooks.example.com", refused: "not_listed", at: at(2 * HOUR), listedNow: true },
      ],
    } satisfies WakeUps);
    const { container } = ui(<WakeUpsSection />);
    const one = await screen.findByText(/agent-one asked to be told at https:\/\/agent\.hooks\.example\.com/);
    expect(one.textContent).toBe(refusedAttemptWords({ agentId: "agent-one", origin: "https://agent.hooks.example.com", refused: "not_listed", at: at(5 * MIN), listedNow: false }));
    expect(one.textContent).toMatch(/not on your list\. To allow it, list it in Settings\.$/);
    expect(screen.getByText(/agent-two asked/).textContent).toMatch(/never calls that address\. The agent must give another one\.$/);
    expect(screen.getByText(/agent-three asked/).textContent).toMatch(/on your list now: the agent can ask again\.$/);
    expect(container.querySelector('[data-state="not_allowed"]')).not.toBeNull();
    for (const a of ["not_listed", "never"] as const) {
      const words = refusedAttemptWords({ agentId: "a", origin: "https://x.example", refused: a, at: at(MIN), listedNow: false });
      for (const sentence of words.split(/(?<=\.) /)) expect(sentence.split(/\s+/).length, sentence).toBeLessThanOrEqual(14);
    }
  });

  it("no refused attempt: no such line", async () => {
    served([req()]);
    ui(<WakeUpsSection />);
    await screen.findByText("Pause");
    expect(screen.queryByText(/asked to be told at/)).toBeNull();
  });

  // Mutation: offer Resume for a suspended request (a resume cannot confirm its address again).
  it("suspended: since when, that the agent's renewal resumes it, and no Resume to press", async () => {
    served([req({ suspended: true, failing: { category: "timeout", since: at(DAY + 2 * HOUR) } })]);
    const { container } = ui(<WakeUpsSection />);
    expect(await screen.findByText("Suspended")).toBeTruthy();
    expect(screen.getByText(`${FAILURE_WORDS.timeout}, since 1d2h ago · until the agent renews it`)).toBeTruthy();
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
    expect(await screen.findByText("Resumed. study-helper is told what matched while paused.")).toBeTruthy();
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
    expect(screen.queryByText(/is told what matched while paused/)).toBeNull();
    expect(resumedToast({ agentId: "study-helper", suspended: false })).toBe("Resumed. study-helper is told what matched while paused.");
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

  // Mutations, each RED: remove without the ConfirmBar, or remove another id; drop from the confirm that the
  // agent can ask again, or how to stop it for good; let the toast claim the agent was told.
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
    expect(REMOVE_BLAST).toBe(
      "It ends now; a waiting wake-up is not sent. Your gate tries to tell the agent, then deletes its secrets. The agent can ask again. To stop it for good, revoke its key or take the sector away.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove the request" }));
    await waitFor(() => expect(M.removeWakeUp).toHaveBeenCalledWith(r.id));
    expect(await screen.findByText(removedToast("trip-planner"))).toBeTruthy();
    expect(removedToast("trip-planner")).toBe("Removed. trip-planner gets no more wake-ups from this request.");
    expect(removedToast("trip-planner")).not.toMatch(/told|tell|heard/);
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
    const soon = await screen.findByText("ends in 5h unless renewed");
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
    expect(screen.queryByText(lineStarting(NO_WAKE_UPS))).toBeNull();
    served([req()]);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
  });

  // Mutations: claim the list is every stream; drop the other-process sentence; say revoking ends it "at once";
  // drop the hour a stdio stream lasts; drop from a confirm how to stop the agent for good.
  it("the line about streams claims only what this process can know, and its fold says what to do for the rest", () => {
    expect(STREAMS_SCOPE).toBe("Lists only streams this gateway process holds.");
    expect(STREAMS_WHY).toBe(
      "Streams another process holds are not listed: stdio ones, or a second server’s. Revoking a key ends that key’s streams within 5 s. A stdio stream has no key. It ends when the agent closes it, its process stops, or after an hour.",
    );
    expect(`${STREAMS_SCOPE} ${STREAMS_WHY}`).not.toMatch(/every (open )?stream|all (open )?streams|at once/i);
    expect(endStreamBlast({ via: "key" })).toBe(
      "It ends now; the agent is told why and can open another. To stop it for good, revoke its key or take the sector away.",
    );
    expect(endStreamBlast({ via: "local" })).toBe("It ends now; the agent is told why and can open another. To stop it for good, close the agent.");
    expect(endedToast("study-helper")).toBe("Ended study-helper’s stream.");
  });

  // Mutations: draw a stream as a request (Pause, Remove, an origin), link the operator to an agent page, or give
  // it a healthy word ("Open") — it is listed only while this process holds it, so the word said nothing more.
  it("an open stream: held open by the agent, through its key; since when, and when it ends at the latest; End only", async () => {
    served([], [stream({ lastMatchAt: at(2 * MIN), lastWakeAt: at(MIN), wakeUps: 3 })]);
    ui(<WakeUpsSection />);
    await waitFor(() => expect(bodyRows()).toHaveLength(1));
    const r = within(bodyRows()[0]);
    expect(r.getByRole("link", { name: "study-helper" }).getAttribute("href")).toBe("/agents/study-helper");
    expect(r.getByText("a stream it holds open")).toBeTruthy();
    expect(r.getByText("through its key")).toBeTruthy();
    expect(r.getByText("matched 2m ago")).toBeTruthy();
    expect(r.getByText("woken 1m ago")).toBeTruthy();
    expect(r.queryByText("Open")).toBeNull();
    expect(bodyRows()[0].querySelector("[data-state]")).toBeNull();
    expect(r.getByText("opened 4m ago")).toBeTruthy();
    expect(r.getByText("ends in 56m at the latest")).toBeTruthy();
    expect(r.getByRole("button", { name: "End" })).toBeTruthy();
    expect(r.queryByRole("button", { name: "Pause" })).toBeNull();
    expect(r.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.getByText(lineStarting(STREAMS_SCOPE))).toBeTruthy();
    expect(screen.queryByText(lineStarting(NO_WAKE_UPS))).toBeNull();
  });

  // Mutation: show a stream's condition as JSON, or drop it.
  it("a stream with a condition says it in words, as a request does", async () => {
    served([], [stream({ arguments: { sectors: ["mail"], kinds: ["appeared"], intervalSeconds: 10, object: "mail", where: { from_address: { eq: "sender@example.com" } } } })]);
    ui(<WakeUpsSection />);
    expect(await screen.findByText('mail where from_address is "sender@example.com"')).toBeTruthy();
    expect(screen.getByText("appeared · every 10 s at most")).toBeTruthy();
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

});

describe("a request or a stream about the health of its connections (connections.health)", () => {
  // MUTATION: read a health request's arguments as a changes request's (kinds, conditions) → red.
  it("says what it asks for: the health of its connections, its sectors or every sector, and its interval; never kinds or a condition", async () => {
    expect(detailLines({ sectors: null, intervalSeconds: 60 }, "connections.health")).toEqual(["every 1 min at most"]);
    expect(detailLines({ sectors: ["mail"], intervalSeconds: 10, window: 5 }, "connections.health")).toEqual(["every 10 s at most", "window: 5"]);
    expect(detailLines({ sectors: null, intervalSeconds: 60 }, "changes.matched")).toEqual(["every kind of change · every 1 min at most"]);
    served(
      [req({ name: "connections.health", arguments: { sectors: null, intervalSeconds: 60 } })],
      [stream({ name: "connections.health", arguments: { sectors: ["mail"], intervalSeconds: 10 } })],
    );
    ui(<WakeUpsSection />);
    expect(await screen.findAllByText("the health of its connections")).toHaveLength(2);
    expect(screen.getByText("every sector it is granted")).toBeTruthy();
    expect(screen.getByText("every 1 min at most")).toBeTruthy();
    expect(screen.getByText("every 10 s at most")).toBeTruthy();
    expect(screen.queryByText(/every kind of change/)).toBeNull();
  });

  // MUTATION: a health request resumed with the changes request's sentence → red.
  it("a resume says what is told: the health changes it missed", () => {
    expect(resumedToast({ agentId: "study-helper", suspended: false, name: "connections.health" })).toBe("Resumed. study-helper is told the health changes it missed.");
    expect(resumedToast({ agentId: "study-helper", suspended: false, name: "changes.matched" })).toBe("Resumed. study-helper is told what matched while paused.");
    expect(resumedToast({ agentId: "study-helper", suspended: true, name: "connections.health" })).toBe("Resumed. It stays suspended until study-helper renews it.");
  });

  // MUTATION: drop the health sentences from the fold, or keep the gloss about counts and kinds → red.
  it("the section's words: the fold tells what a health wake-up carries and never carries; the gloss and the empty lists name no counts", async () => {
    expect(HOW_WAKE_UPS_WORK).toContain("A health wake-up names the connection and one state word.");
    expect(HOW_WAKE_UPS_WORK).toContain("It never carries the source’s name, the account or the error.");
    expect(NO_WAKE_UPS).toBe("No agent has a saved wake-up request or a stream in this gateway process.");
    expect(noWakeUpsFor("study-helper")).toBe("study-helper has no saved wake-up request and no stream in this gateway process.");
    served([]);
    ui(<WakeUpsSection />);
    expect(await screen.findByText(lineStarting(NO_WAKE_UPS))).toBeTruthy();
    expect(screen.getByText("never the content")).toBeTruthy();
    expect(screen.queryByText(/counts and kinds/)).toBeNull();
  });
});
