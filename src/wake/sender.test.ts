// The webhook sender against real sockets on loopback, DB-free (design note §8, the threat table). The
// sender is the real one; only the network is the test's: a resolver it controls (it never patches the
// system's) and a dial that routes the test's "public" addresses to HTTPS receivers on loopback and dials
// any other address for real, so a check that let one through would reach a real listener and be counted.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { verifyWebhookRequest } from "@modelcontextprotocol/client/ext/events";
import { createRestApp } from "../rest/index.js";
import { __setWakeNetworkForTests } from "./network.js";
import { __setAttemptMsForTests, ATTEMPT_MS, CALLS_PER_ORIGIN, CALLS_PER_PROCESS, CATEGORIES, categoryOf, post, READ_BYTES, takeSlot, type Outcome } from "./sender.js";
import { classOfAddress, mayConnect } from "./address.js";
import { parseCallbackUrl, type CallbackUrl } from "./url.js";
import { newWebhookId, secretKey, signature } from "./sign.js";
import { NAMES, PUBLIC_A, PUBLIC_B, startCounter, startReceiver, TestNet, type Counter, type Receiver } from "../test-support/wake-net.js";
import { testCerts } from "../test-support/tls.js";

const CERTS = testCerts(NAMES, [PUBLIC_A, PUBLIC_B]);
const SECRET = "whsec_" + Buffer.from("an invented secret for the sender tests!").toString("base64");
let net: TestNet;
let receiver: Receiver;
let counter: Counter;

const url = (text: string): CallbackUrl => {
  const u = parseCallbackUrl(text);
  if (typeof u === "string") throw new Error(`test URL refused: ${u}`);
  return u;
};
const send = (text: string, listed = false, body = "{}"): Promise<Outcome> => post({ url: url(text), listed }, {}, body);

beforeAll(async () => {
  counter = await startCounter();
});
afterAll(async () => {
  await counter.close();
});
beforeEach(async () => {
  net = new TestNet(CERTS);
  __setWakeNetworkForTests(net);
  receiver = await startReceiver(undefined, CERTS);
  net.route(PUBLIC_A, receiver.port);
  net.route(PUBLIC_B, receiver.port);
});
afterEach(async () => {
  __setWakeNetworkForTests(null);
  __setAttemptMsForTests(null);
  await receiver.close();
});

describe("the address checked is the address connected to", () => {
  it("a name public at the first attempt and private at the second: the second makes no connection; one lookup per attempt", async () => {
    net.answer("rebind.hooks.test", [PUBLIC_A], ["127.0.0.1"]);
    const first = await send(`https://rebind.hooks.test:${counter.port}/in`);
    expect(first).toMatchObject({ status: 200 });
    expect(net.dials).toEqual([{ address: PUBLIC_A, port: counter.port }]); // exactly what was checked
    expect(receiver.connections).toBe(1);
    const second = await send(`https://rebind.hooks.test:${counter.port}/in`);
    expect(second).toEqual({ error: "connection_refused" });
    expect(net.dials).toHaveLength(1); // no dial for the second attempt
    expect(counter.connections).toBe(0); // and the loopback listener the name pointed at saw nothing
    expect(net.resolvesOf("rebind.hooks.test")).toBe(2); // one lookup per attempt, never a second one before the connect
  });

  it("a name with one public and one private address is refused, whichever comes first, with no connection", async () => {
    for (const answers of [[PUBLIC_A, "10.0.0.7"], ["192.168.1.7", PUBLIC_A], [PUBLIC_A, "::1"]]) {
      net.answer("mixed.hooks.test", answers);
      expect(await send("https://mixed.hooks.test/in"), answers.join(" ")).toEqual({ error: "connection_refused" });
    }
    expect(net.dials).toEqual([]);
  });

  it("a name that does not resolve and a private one answer alike, before any connection", async () => {
    net.answer("private.hooks.test", ["10.1.2.3"]);
    const none = await send("https://nowhere.hooks.test/in");
    const priv = await send("https://private.hooks.test/in");
    expect(none).toEqual(priv);
    expect(none).toEqual({ error: "connection_refused" });
    expect(net.dials).toEqual([]);
  });
});

/** Every form of an address that must never be called, as the resolver gives it and as a literal URL. */
const NEVER = [
  "127.0.0.1", "127.1.2.3", "0.0.0.0", "0.1.2.3", "169.254.169.254", "169.254.0.1", "224.0.0.1", "239.255.255.250", "255.255.255.255", "240.0.0.1",
  "192.0.2.1", "198.51.100.1", "203.0.113.1", "198.18.0.1", "192.0.0.1",
  "::1", "::", "fe80::1", "fe80::1%lo0", "fec0::1", "ff02::1", "ff05::2",
  "::ffff:127.0.0.1", "::ffff:7f00:1", "::127.0.0.1", "::ffff:169.254.169.254", "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::1", "64:ff9b:1::a00:1",
  "2002:7f00:1::1", "2001::1", "2001:db8::1", "100::1", "3fff::1", "5f00::1",
];
const PRIVATE = ["10.0.0.1", "10.255.255.254", "172.16.0.1", "172.31.255.254", "192.168.0.1", "192.168.255.254", "100.64.0.1", "100.127.255.254", "fc00::1", "fd12:3456::1", "::ffff:10.0.0.1", "64:ff9b::a00:1"];
const LITERALS = [
  "https://127.0.0.1/", "https://2130706433/", "https://0x7f000001/", "https://017700000001/", "https://0x7f.1/", "https://127.1/", "https://%31%32%37.0.0.1/",
  "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://[0:0:0:0:0:ffff:7f00:1]/", "https://169.254.169.254/", "https://[fe80::1]/", "https://0/", "https://[::]/",
  "https://10.0.0.1/", "https://192.168.1.1/", "https://[fd00::1]/",
];

describe("private, loopback, link-local, metadata, unspecified, multicast, mapped and NAT64 addresses", () => {
  it("each form, as a name's answer: no connection without the list, and none with it for what is never allowed", async () => {
    for (const a of NEVER) {
      net.answer("x.hooks.test", [a]);
      expect(await send(`https://x.hooks.test:${counter.port}/`), a).toEqual({ error: "connection_refused" });
      expect(await send(`https://x.hooks.test:${counter.port}/`, true), `${a}, listed`).toEqual({ error: "connection_refused" });
      expect(classOfAddress(a), a).toBe("never");
    }
    for (const a of PRIVATE) {
      net.answer("x.hooks.test", [a]);
      expect(await send(`https://x.hooks.test:${counter.port}/`), a).toEqual({ error: "connection_refused" });
      expect(classOfAddress(a), a).toBe("private");
    }
    expect(net.dials).toEqual([]);
    expect(counter.connections).toBe(0);
  });

  it("a private address IS called for a listed origin (the list's meaning), and only then", async () => {
    net.answer("c.hooks.test", ["10.0.0.9"]);
    net.route("10.0.0.9", receiver.port);
    expect(await send("https://c.hooks.test/in")).toEqual({ error: "connection_refused" });
    expect(net.dials).toEqual([]);
    expect(await send("https://c.hooks.test/in", true)).toMatchObject({ status: 200 });
    expect(net.dials).toEqual([{ address: "10.0.0.9", port: 443 }]);
    expect(net.lookupCalls.get("c.hooks.test")).toBe(1); // a listed origin is looked up by the system resolver
    expect(net.resolvesOf("c.hooks.test")).toBe(1); // the first, unlisted attempt used the DNS query
  });

  it("each literal form of a URL, decimal, hex, octal, short and percent-encoded included: no connection, listed or not", async () => {
    // A listed private literal is dialled: to the receiver, whose certificate does not name that address.
    for (const a of ["10.0.0.1", "192.168.1.1", "fd00::1"]) net.route(a, receiver.port);
    for (const text of LITERALS) {
      const u = parseCallbackUrl(text);
      expect(typeof u, text).toBe("object");
      expect(await send(text), text).toEqual({ error: "connection_refused" });
      expect(await send(text, true), `${text}, listed`).toEqual(classOfAddress((u as CallbackUrl).hostname) === "private" ? { error: "tls_error" } : { error: "connection_refused" });
    }
    // A listed private literal reaches only the dial (routed nowhere here); never-allowed ones never do.
    expect(net.dials.every((d) => classOfAddress(d.address) === "private")).toBe(true);
  });

  it("every address of this machine's own interfaces is never called, listed or not", async () => {
    const own = Object.values(networkInterfaces()).flat().filter((i): i is NonNullable<typeof i> => !!i).map((i) => i.address);
    expect(own.length).toBeGreaterThan(0);
    for (const a of own) {
      expect(mayConnect(a, false), a).toBe(false);
      expect(mayConnect(a, true), `${a}, listed`).toBe(false);
      net.answer("own.hooks.test", [a]);
      expect(await send(`https://own.hooks.test:${counter.port}/`, true), a).toEqual({ error: "connection_refused" });
    }
    expect(net.dials).toEqual([]);
  });
});

describe("redirects, schemes, credentials", () => {
  it("a 302 to a loopback listener is not followed: the listener sees nothing, and the attempt is a failure", async () => {
    receiver.behave = (_s, res) => res.writeHead(302, { location: `https://127.0.0.1:${counter.port}/` }).end();
    net.answer("a.hooks.test", [PUBLIC_A]);
    const o = await send("https://a.hooks.test/in");
    expect(o).toMatchObject({ status: 302 });
    expect(categoryOf(o)).toBe("http_4xx");
    expect(counter.connections).toBe(0);
  });

  it("plain http and credentials are refused before anything else", async () => {
    expect(parseCallbackUrl("http://a.hooks.test/in")).toBe("not_https");
    expect(parseCallbackUrl("http://127.0.0.1/")).toBe("not_https");
    expect(parseCallbackUrl("https://user:pass@a.hooks.test/in")).toBe("credentials");
    expect(parseCallbackUrl("https://user@a.hooks.test/in")).toBe("credentials");
    expect(parseCallbackUrl("ftp://a.hooks.test/")).toBe("not_https");
    expect(parseCallbackUrl("not a url")).toBe("malformed");
    expect(parseCallbackUrl(`https://a.hooks.test/${"x".repeat(3000)}`)).toBe("malformed");
    expect(net.dials).toEqual([]);
  });

  it("TLS is verified against the callback's name: a certificate from another root, or for another name, is tls_error", async () => {
    const other = await startReceiver(undefined, testCerts(["elsewhere.test"]));
    try {
      net.answer("b.hooks.test", [PUBLIC_B]);
      net.route(PUBLIC_B, other.port);
      expect(await send("https://b.hooks.test/in")).toEqual({ error: "tls_error" });
      net.route(PUBLIC_B, receiver.port);
      net.answer("unnamed.example.test", [PUBLIC_B]);
      expect(await send("https://unnamed.example.test/in")).toEqual({ error: "tls_error" }); // the certificate does not name it
      expect(receiver.seen).toEqual([]);
    } finally {
      await other.close();
    }
  });
});

describe("Postern's own admin API is never reached", () => {
  it("by loopback, by this machine's address, by a name for either, by a redirect, or by a listed origin: the REST app counts zero", async () => {
    let requests = 0;
    let connections = 0;
    const app = createRestApp();
    const rest = createServer((req, res) => {
      requests++;
      app(req, res);
    });
    rest.on("connection", () => connections++);
    await new Promise<void>((r) => rest.listen(0, "127.0.0.1", r));
    const port = (rest.address() as { port: number }).port;
    try {
      const own = Object.values(networkInterfaces()).flat().filter((i): i is NonNullable<typeof i> => !!i && !i.internal).map((i) => i.address);
      net.answer("admin.hooks.test", ["127.0.0.1"]);
      const tries: [string, boolean][] = [
        [`https://127.0.0.1:${port}/api/agents`, false],
        [`https://127.0.0.1:${port}/api/agents`, true],
        [`https://[::ffff:127.0.0.1]:${port}/api/agents`, true],
        [`https://admin.hooks.test:${port}/api/agents`, false],
        [`https://admin.hooks.test:${port}/api/agents`, true],
        ...own.map((a): [string, boolean] => [`https://${a.includes(":") ? `[${a.split("%")[0]}]` : a}:${port}/api/agents`, true]),
      ];
      for (const [text, listed] of tries) expect(await send(text, listed), `${text} ${listed}`).toEqual({ error: "connection_refused" });
      for (const a of own) {
        net.answer("mine.hooks.test", [a]);
        expect(await send(`https://mine.hooks.test:${port}/api/agents`, true), a).toEqual({ error: "connection_refused" });
      }
      receiver.behave = (_s, res) => res.writeHead(302, { location: `https://127.0.0.1:${port}/api/agents` }).end();
      net.answer("a.hooks.test", [PUBLIC_A]);
      expect(await send("https://a.hooks.test/in")).toMatchObject({ status: 302 });
      expect(net.dials.map((d) => d.address)).toEqual([PUBLIC_A]);
      expect({ requests, connections }).toEqual({ requests: 0, connections: 0 });
    } finally {
      await new Promise((r) => rest.close(r));
    }
  });
});

describe("slow, endless and huge receivers", () => {
  it("a silent receiver ends at the attempt's limit, 5 s, in real time", async () => {
    receiver.behave = () => {}; // never answers
    net.answer("slow.hooks.test", [PUBLIC_A]);
    const t0 = Date.now();
    expect(await send("https://slow.hooks.test/in")).toEqual({ error: "timeout" });
    const ms = Date.now() - t0;
    expect(ms).toBeGreaterThanOrEqual(ATTEMPT_MS - 50);
    expect(ms).toBeLessThan(ATTEMPT_MS + 1_000);
  }, 10_000);

  it("a byte a second ends at the limit too; a 5 MiB answer is cut at the read bound", async () => {
    __setAttemptMsForTests(1_500);
    receiver.behave = (_s, res) => {
      res.writeHead(200);
      const t = setInterval(() => (res.writableEnded ? clearInterval(t) : res.write("x")), 1_000);
      res.on("close", () => clearInterval(t));
    };
    net.answer("slow.hooks.test", [PUBLIC_A]);
    const t0 = Date.now();
    expect(await send("https://slow.hooks.test/in")).toEqual({ error: "timeout" });
    expect(Date.now() - t0).toBeLessThan(2_500);
    receiver.behave = (_s, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(Buffer.alloc(5 * 1024 * 1024, "y"));
    };
    const big = await send("https://slow.hooks.test/in");
    expect("body" in big && big.body.length).toBeLessThanOrEqual(READ_BYTES);
    expect("status" in big && big.status).toBe(200);
    // An answer that goes on for ever: the sender stops reading at the bound and closes, at once.
    receiver.behave = (_s, res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(READ_BYTES * 2, "z"));
    };
    const t1 = Date.now();
    const endless = await send("https://slow.hooks.test/in");
    expect("status" in endless && endless.status).toBe(200);
    expect(Date.now() - t1).toBeLessThan(1_000);
  });

  it("at most 2 calls at once per origin and 8 in the process; a slow origin does not hold another one", async () => {
    __setAttemptMsForTests(1_500);
    const held: (() => void)[] = [];
    for (let i = 0; i < CALLS_PER_ORIGIN; i++) held.push(takeSlot("https://slow.hooks.test")!);
    expect(takeSlot("https://slow.hooks.test")).toBeNull();
    for (let i = 0; i < CALLS_PER_PROCESS - CALLS_PER_ORIGIN; i++) held.push(takeSlot(`https://o${i}.hooks.test`)!);
    expect(held.every(Boolean)).toBe(true);
    expect(takeSlot("https://other.hooks.test")).toBeNull();
    for (const h of held) h();
    // Two silent calls to one origin; a call to another origin answers at once beside them.
    receiver.behave = (s, res) => (s.headers.host?.startsWith("slow.") ? undefined : res.writeHead(200).end());
    net.answer("slow.hooks.test", [PUBLIC_A]);
    net.answer("b.hooks.test", [PUBLIC_B]);
    const slow = [send("https://slow.hooks.test/in"), send("https://slow.hooks.test/in")];
    const t0 = Date.now();
    expect(await send("https://b.hooks.test/in")).toMatchObject({ status: 200 });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(await Promise.all(slow)).toEqual([{ error: "timeout" }, { error: "timeout" }]);
  });
});

describe("what an attempt says, and how it is signed", () => {
  it("every outcome is an answer or one of the six categories: no message, address or time", async () => {
    const outcomes: Outcome[] = [];
    net.answer("a.hooks.test", [PUBLIC_A]);
    for (const status of [200, 204, 301, 400, 404, 410, 413, 429, 500, 503]) {
      receiver.behave = (_s, res) => res.writeHead(status).end("an invented message with an address 10.0.0.1");
      outcomes.push(await send("https://a.hooks.test/in"));
    }
    outcomes.push(await send("https://nowhere.hooks.test/in"));
    for (const o of outcomes) {
      const c = categoryOf(o);
      if (c !== null) expect(CATEGORIES).toContain(c);
      expect(Object.keys(o).sort()).toEqual("error" in o ? ["error"] : ["body", "status"]);
    }
    expect(outcomes.map(categoryOf)).toEqual([null, null, "http_4xx", "http_4xx", "http_4xx", "http_4xx", "http_4xx", "http_4xx", "http_5xx", "http_5xx", "connection_refused"]);
  });

  it("the signature verifies with the 2.x client package's own verifier, over the exact body, with the subscription id", async () => {
    net.answer("a.hooks.test", [PUBLIC_A]);
    const key = secretKey(SECRET)!;
    const body = JSON.stringify({ eventId: "wk_x", name: "changes.matched", timestamp: new Date().toISOString(), data: { count: 1 }, cursor: "c" });
    const id = newWebhookId();
    const ts = Math.floor(Date.now() / 1000);
    await post({ url: url("https://a.hooks.test/in"), listed: false }, { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": signature([key], id, ts, body), "x-mcp-subscription-id": "sub_test" }, body);
    const seen = receiver.seen[0];
    const request = new Request("https://a.hooks.test/in", { method: "POST", headers: seen.headers as Record<string, string>, body: seen.body });
    const verified = await verifyWebhookRequest(request, { forSubscription: (s) => (s === "sub_test" ? [SECRET] : undefined), pending: () => [] });
    expect(verified).toMatchObject({ kind: "event", subscriptionId: "sub_test", webhookId: id });
    const forged = new Request("https://a.hooks.test/in", { method: "POST", headers: seen.headers as Record<string, string>, body: seen.body.replace('"count":1', '"count":2') });
    expect((await verifyWebhookRequest(forged, { forSubscription: () => [SECRET], pending: () => [] })).kind).toBe("rejected");
  });
});
