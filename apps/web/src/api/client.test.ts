// api.setSyncInterval wire-shape test (spec sync-cadence-control, Child B): the client must hit
// the frozen route `POST /api/connectors/:id/sync-interval` with the strict `{ interval_sec }`
// body — null serialized explicitly (the reset), never dropped — and surface the typed 400 the
// backend answers for a below-floor value as a RestError carrying the server's message.

import { afterEach, describe, expect, it, vi } from "vitest";
import { api, NotServedError, RestError } from "./client";

function stubFetch(status: number, body: unknown) {
  const fn = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("api.setSyncInterval", () => {
  it("the shipped Console addresses the gateway at its own origin — request paths are relative", async () => {
    // The LITERAL path, not `${GATEWAY_URL}${path}`: interpolating the same constant on both sides
    // is an identity that holds for every possible default, so it could not fail. The Console is
    // served BY the gateway (src/rest/static.ts), so its origin IS the gateway's — a baked absolute
    // origin makes it work at exactly one address and accuse itself of being down at every other.
    const fetchFn = stubFetch(200, { ok: true });
    const r = await api.setSyncInterval("c1", 3600);
    expect(r).toEqual({ ok: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/connectors/c1/sync-interval");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ interval_sec: 3600 });
  });

  it("no absolute origin is ever baked into a request URL", async () => {
    const fetchFn = stubFetch(200, { ok: true });
    await api.setSyncInterval("c1", 3600);
    const [url] = fetchFn.mock.calls[0] as unknown as [string];
    expect(url).not.toMatch(/^[a-z]+:\/\//i);
    expect(url.startsWith("/")).toBe(true);
  });

  it("serializes the null reset explicitly (interval_sec: null, not an absent key)", async () => {
    const fetchFn = stubFetch(200, { ok: true });
    await api.setSyncInterval("c1", null);
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.body).toBe('{"interval_sec":null}');
  });

  it("surfaces the typed below-floor 400 as a RestError with the server's message", async () => {
    stubFetch(400, { error: "interval_sec below the connector floor (3600s)" });
    const err = await api.setSyncInterval("c1", 300).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RestError);
    expect((err as RestError).status).toBe(400);
    expect((err as RestError).message).toContain("floor");
  });

  it("surfaces the non-poll 409", async () => {
    stubFetch(409, { error: "cadence applies only to poll connections" });
    const err = await api.setSyncInterval("c-push", 3600).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RestError);
    expect((err as RestError).status).toBe(409);
  });
});

// ONE source for the OAuth redirect_uri, and it is the gateway (ADR 0035 §D4). The Console asks and
// renders; it never composes the string itself.
describe("api.oauthRedirectUri", () => {
  it("the redirect URI the Console shows comes from the gateway, verbatim", async () => {
    // Deliberately a host the Console could NEVER derive from its own origin: if the method
    // synthesized the value, this exact string could not come back.
    const fetchFn = stubFetch(200, {
      provider: "google",
      configured: true,
      clientId: "cid",
      confidential: true,
      redirectUri: "https://gw.example.com/api/oauth/google/callback",
    });
    const uri = await api.oauthRedirectUri("google");
    expect(uri).toBe("https://gw.example.com/api/oauth/google/callback");
    const [url] = fetchFn.mock.calls[0] as unknown as [string];
    expect(url).toBe("/api/oauth/google/app");
  });

  it("a gateway that cannot report its redirect URI is reported as not served, never as a blank one", async () => {
    // An older or misconfigured gateway answers the route without the field. `undefined` rendered
    // into a <code> is exactly the invented-value failure this whole unit removes.
    stubFetch(200, { provider: "google", configured: true, clientId: "cid", confidential: true });
    const err = await api.oauthRedirectUri("google").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotServedError);
    expect((err as NotServedError).reason).toBe("no_route");
    expect((err as NotServedError).message).toBe(
      "Not served — this gateway did not answer with the redirect URI it uses.",
    );
  });
});

// ADR 0043 §4: a paused Google connection that the other Google path also reads resumes only with the
// person's answer, and the gateway's route takes it as the strict body `{ anotherAccount: true }`.
// MUTATION: drop the answer from the request, or send a body on a plain resume → red.
describe("api.resume", () => {
  it("sends the same-account answer as the body, and no body without one", async () => {
    const fetchFn = stubFetch(200, { connectionId: "c1", status: "active" });
    await api.resume("c1", { anotherAccount: true });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/connectors/c1/resume");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ anotherAccount: true });

    await api.resume("c1");
    const [, plain] = fetchFn.mock.calls[1] as unknown as [string, RequestInit];
    expect(plain.body).toBeUndefined();
  });
});

// Fix round F4: the erase page bounds its wait for the export and must be able to END the request,
// or a file would still arrive after the page said the export failed.
describe("api.exportBundle", () => {
  // MUTATION: drop `if (signal) init.signal = signal;` in `requestWithHeaders` → RED.
  it("hands the caller's signal to the request, and sends none when there is none", async () => {
    const fetchFn = stubFetch(200, { manifest: {}, data: {} });
    const stop = new AbortController();
    await api.exportBundle(stop.signal);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/export");
    expect(init.signal).toBe(stop.signal);

    await api.exportBundle();
    const [, plain] = fetchFn.mock.calls[1] as unknown as [string, RequestInit];
    expect(plain.signal).toBeUndefined();
  });
});

// after-an-erase-a-bank-is-told-truly.md, review B1: the person's "Remove here only" must reach the gateway.
describe("api.disconnectConnection", () => {
  // MUTATION: the client drops `removeEvenIfStillLinked` from the DELETE body → red.
  it("sends the confirm token, and the flag only when the person chose to remove the bank anyway", async () => {
    const fetchFn = stubFetch(200, { connectionId: "c1", deleted: {}, credentialRemoved: true, plaid: { unlinked: false } });
    await api.disconnectConnection("c1", "c1");
    await api.disconnectConnection("c1", "c1", { removeEvenIfStillLinked: true });
    const calls = fetchFn.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls.map(([url, init]) => [url, init.method])).toEqual([
      ["/api/connectors/c1", "DELETE"],
      ["/api/connectors/c1", "DELETE"],
    ]);
    expect(JSON.parse(calls[0][1].body as string)).toEqual({ confirmToken: "c1" });
    expect(JSON.parse(calls[1][1].body as string)).toEqual({ confirmToken: "c1", removeEvenIfStillLinked: true });
  });

  it("a 409 keeps its code, which the page answers", async () => {
    stubFetch(409, { error: "Plaid did not confirm the unlink, so nothing was removed.", code: "plaid_not_unlinked" });
    const err = await api.disconnectConnection("c1", "c1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RestError);
    expect(((err as RestError).body as { code?: string }).code).toBe("plaid_not_unlinked");
  });
});
