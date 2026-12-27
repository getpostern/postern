// The webhook sender against real sockets on loopback, DB-free (design note §8, the threat table). The
// sender is the real one; only the network is the test's: a resolver it controls (it never patches the
// system's) and a dial that routes the test's "public" addresses to HTTPS receivers on loopback, reaches
// loopback only on the test's own listeners (a counting one, so a check that let loopback through is seen),
// and refuses every other address without a packet (src/test-support/wake-net.ts).

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { verifyWebhookRequest } from "@modelcontextprotocol/client/ext/events";
import { createRestApp } from "../rest/index.js";
import { __setWakeNetworkForTests } from "./network.js";
import { __setAttemptMsForTests, ATTEMPT_MS, LOOKUPS_AT_ONCE, CALLS_PER_KEY, CALLS_PER_ORIGIN, CALLS_PER_PROCESS, CATEGORIES, callsInFlight, categoryOf, post, READ_BYTES, takeSlot, type Outcome } from "./sender.js";
import { __setOwnInterfacesForTests, classOfAddress, mayConnect, refusalOf, type RuleRefusal } from "./address.js";
import { __setListenersForTests } from "../gateway/listeners.js";
import { parseCallbackUrl, type CallbackUrl } from "./url.js";
import { CALLBACK_USER_AGENT, carriesCallbackMark } from "../gateway/callback-mark.js";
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
const send = (text: string, listed = false, body = '{"type":"invented"}'): Promise<Outcome> => post({ url: url(text), listed }, {}, body);
/** A refusal by the address rules: `connection_refused` to every caller, and why, for the person only. */
const refused = (why: RuleRefusal): Outcome => ({ error: "connection_refused", refused: why });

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
  net.ownLoopback(counter.port); // a wrong dial to loopback reaches the counting listener, and only it
});
afterEach(async () => {
  __setWakeNetworkForTests(null);
  __setAttemptMsForTests(null);
  __setOwnInterfacesForTests(null);
  __setListenersForTests(null);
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
    expect(second).toEqual(refused("never"));
    expect(net.dials).toHaveLength(1); // no dial for the second attempt
    expect(counter.connections).toBe(0); // and the loopback listener the name pointed at saw nothing
    expect(net.resolvesOf("rebind.hooks.test")).toBe(2); // one lookup per attempt, never a second one before the connect
  });

  it("a name with one public and one private address is refused, whichever comes first, with no connection", async () => {
    for (const [answers, why] of [[[PUBLIC_A, "10.0.0.7"], "not_listed"], [["192.168.1.7", PUBLIC_A], "not_listed"], [[PUBLIC_A, "::1"], "never"], [["10.0.0.7", "::1"], "never"]] as const) {
      net.answer("mixed.hooks.test", [...answers]);
      expect(await send("https://mixed.hooks.test/in"), answers.join(" ")).toEqual(refused(why));
    }
    expect(net.dials).toEqual([]);
  });

  it("a name that does not resolve and a private one answer alike, before any connection; only the person's word differs", async () => {
    net.answer("private.hooks.test", ["10.1.2.3"]);
    const none = await send("https://nowhere.hooks.test/in");
    const priv = await send("https://private.hooks.test/in");
    expect(categoryOf(none)).toBe(categoryOf(priv));
    expect(none).toEqual({ error: "connection_refused" }); // nobody answered: not a refusal by rule
    expect(priv).toEqual(refused("not_listed"));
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
      expect(await send(`https://x.hooks.test:${counter.port}/`), a).toEqual(refused("never"));
      expect(await send(`https://x.hooks.test:${counter.port}/`, true), `${a}, listed`).toEqual(refused("never"));
      expect(classOfAddress(a), a).toBe("never");
    }
    for (const a of PRIVATE) {
      net.answer("x.hooks.test", [a]);
      expect(await send(`https://x.hooks.test:${counter.port}/`), a).toEqual(refused("not_listed"));
      expect(classOfAddress(a), a).toBe("private");
    }
    expect(net.dials).toEqual([]);
    expect(counter.connections).toBe(0);
  });

  it("a private address IS called for a listed origin (the list's meaning), and only then", async () => {
    net.answer("c.hooks.test", ["10.0.0.9"]);
    net.route("10.0.0.9", receiver.port);
    expect(await send("https://c.hooks.test/in")).toEqual(refused("not_listed"));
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
      const isPrivate = classOfAddress((u as CallbackUrl).hostname) === "private";
      expect(await send(text), text).toEqual(refused(isPrivate ? "not_listed" : "never"));
      expect(await send(text, true), `${text}, listed`).toEqual(isPrivate ? { error: "tls_error" } : refused("never"));
    }
    // A listed private literal reaches only the dial (routed nowhere here); never-allowed ones never do.
    expect(net.dials.every((d) => classOfAddress(d.address) === "private")).toBe(true);
  });

  it("this machine's own addresses, as its interfaces really are: loopback and link-local never; the others only for a listed origin", async () => {
    const own = Object.values(networkInterfaces()).flat().filter((i): i is NonNullable<typeof i> => !!i).map((i) => i.address);
    expect(own.length).toBeGreaterThan(0);
    for (const a of own) {
      const never = classOfAddress(a) === "never";
      expect(mayConnect(a, false, 443), a).toBe(false);
      expect(mayConnect(a, true, 443), `${a}, listed`).toBe(!never);
      net.answer("own.hooks.test", [a]);
      const before = net.dials.length;
      expect(await send(`https://own.hooks.test:${counter.port}/`), a).toEqual(refused(never ? "never" : "not_listed"));
      expect(net.dials.length, `${a}: no dial when not listed`).toBe(before);
    }
    // Loopback never reaches the counting listener, listed or not.
    expect(counter.connections).toBe(0);
  });
});

describe("the home network as this machine sees it, and every IPv6 form that carries an IPv4 address", () => {
  it("an address in an on-link prefix of any interface (IPv4 and IPv6, by the interface's own mask) is called only for a listed origin; own addresses too", async () => {
    __setOwnInterfacesForTests(() => [
      { address: "127.0.0.1", cidr: "127.0.0.1/8" },
      { address: "81.2.69.10", cidr: "81.2.69.10/24" }, // a public address on the LAN
      { address: "2a02:1810:0:1::10", cidr: "2a02:1810:0:1::10/64" }, // a global IPv6 /64, shielded from outside
    ]);
    for (const a of ["81.2.69.20", "81.2.69.254", "::ffff:81.2.69.20", "2a02:1810:0:1::99", "2a02:1810:0:1:ffff::1"]) {
      expect(mayConnect(a, false, 443), a).toBe(false);
      expect(mayConnect(a, true, 443), `${a}, listed`).toBe(true);
    }
    for (const a of ["81.2.69.10", "2a02:1810:0:1::10"]) {
      // This machine's own addresses: like the home network, only for a listed origin.
      expect(mayConnect(a, false, 443), a).toBe(false);
      expect(mayConnect(a, true, 443), `${a}, listed`).toBe(true);
    }
    expect(mayConnect("127.0.0.1", true, 443)).toBe(false); // its loopback: never
    for (const a of ["81.2.70.1", "2a02:1810:0:2::1"]) expect(mayConnect(a, false, 443), a).toBe(true); // the next prefix: the internet
    // Through the sender: the name answers a LAN address; no connection without the list.
    net.answer("lan.hooks.test", ["81.2.69.20"]);
    expect(await send(`https://lan.hooks.test:${counter.port}/`)).toEqual(refused("not_listed"));
    expect(net.dials).toEqual([]);
  });

  it("IPv4-mapped, IPv4-compatible, IPv4-translated, NAT64 and ISATAP forms are judged by the IPv4 address they carry", () => {
    for (const [a, k] of [
      ["::ffff:127.0.0.1", "never"],
      ["::ffff:10.1.2.3", "private"],
      ["::ffff:0:127.0.0.1", "never"], // IPv4-translated (::ffff:0:0:0/96)
      ["::ffff:0:10.1.2.3", "private"],
      ["::ffff:0:169.254.169.254", "never"],
      ["::ffff:0:81.2.69.20", "public"],
      ["::127.0.0.1", "never"],
      ["64:ff9b::a9fe:a9fe", "never"], // NAT64 of the metadata address
      ["64:ff9b::10.1.2.3", "private"],
      ["2a02:1810::5efe:127.0.0.1", "never"], // ISATAP
      ["2a02:1810::200:5efe:169.254.169.254", "never"],
      ["2a02:1810::5efe:10.1.2.3", "never"],
    ] as const) {
      expect(classOfAddress(a), a).toBe(k);
    }
    expect(mayConnect("::ffff:0:10.1.2.3", true, 443)).toBe(true); // listed, like the private address it carries
    expect(mayConnect("2a02:1810::5efe:10.1.2.3", true, 443)).toBe(false); // an ISATAP form of a private address: never
  });
});

describe("metadata addresses, and an IPv4 carried in any IPv6 form judged in full", () => {
  it("cloud metadata and host addresses are never called, also for a listed origin, in any form", async () => {
    const metadata = ["169.254.169.254", "169.254.170.2", "169.254.0.23", "100.100.100.200", "168.63.129.16", "192.0.0.192", "fd00:ec2::254", "fd20:ce::254"];
    for (const a of [...metadata, "::ffff:100.100.100.200", "::ffff:0:168.63.129.16", "64:ff9b::6464:64c8", "2a02:1810::5efe:100.100.100.200"]) {
      expect(classOfAddress(a), a).toBe("never");
      expect(mayConnect(a, true, 443), `${a}, listed`).toBe(false);
    }
    net.answer("md.hooks.test", ["fd00:ec2::254"]);
    net.route("fd00:ec2::254", receiver.port);
    expect(await send("https://md.hooks.test/in", true)).toEqual(refused("never"));
    expect(net.dials).toEqual([]);
    // Their neighbours in a listable range stay listable.
    expect(mayConnect("100.100.100.201", true, 443)).toBe(true);
    expect(mayConnect("fd00:ec2::253", true, 443)).toBe(true);
  });

  it("an IPv4 address carried in an ISATAP or translated form is judged against this machine's own and on-link addresses too", () => {
    __setOwnInterfacesForTests(() => [{ address: "81.2.69.10", cidr: "81.2.69.10/24" }]);
    for (const a of ["2a02:1810::5efe:81.2.69.10", "2a02:1810::200:5efe:81.2.69.10", "::ffff:0:81.2.69.10"]) {
      expect(mayConnect(a, false, 443), a).toBe(false);
      expect(mayConnect(a, true, 443), `${a}, listed`).toBe(true); // this machine: only for a listed origin
    }
    for (const a of ["2a02:1810::5efe:81.2.69.20", "::ffff:0:81.2.69.20"]) {
      expect(mayConnect(a, false, 443), a).toBe(false); // the home network
      expect(mayConnect(a, true, 443), `${a}, listed`).toBe(true);
    }
    expect(mayConnect("2a02:1810::5efe:81.2.70.20", false, 443)).toBe(true);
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

/** Invented interfaces of this machine, in the two shapes: as a native process, and inside a container. */
const NATIVE = [
  { address: "127.0.0.1", cidr: "127.0.0.1/8" },
  { address: "::1", cidr: "::1/128" },
  { address: "192.168.77.5", cidr: "192.168.77.5/24" }, // its network address
  { address: "2a02:1810:0:1::10", cidr: "2a02:1810:0:1::10/64" }, // a global IPv6 address
  { address: "100.101.102.103", cidr: "100.101.102.103/32" }, // a VPN address
  { address: "81.2.69.10", cidr: null }, // a public address with no mask known: not on-link, still this machine
];
const CONTAINER = [
  { address: "127.0.0.1", cidr: "127.0.0.1/8" },
  { address: "172.17.0.2", cidr: "172.17.0.2/16" }, // the container's own bridge address
];
const OWN_NATIVE = ["192.168.77.5", "2a02:1810:0:1::10", "100.101.102.103", "81.2.69.10"];
const host = (a: string) => (a.includes(":") ? `[${a}]` : a);

describe("an address of this machine: called only for a listed origin, never loopback, never an edge's own port", () => {
  it("each own address that is not loopback, in both shapes, is dialled for a listed origin and refused with no dial when not listed", async () => {
    for (const [shape, ifaces, own] of [["native", NATIVE, OWN_NATIVE], ["container", CONTAINER, ["172.17.0.2"]]] as const) {
      __setOwnInterfacesForTests(() => [...ifaces]);
      for (const a of own) {
        expect(refusalOf(a, false, 443), `${shape} ${a}`).toBe("not_listed");
        expect(refusalOf(a, true, 443), `${shape} ${a}, listed`).toBeNull();
        net.answer("own.hooks.test", [a]);
        net.dials.length = 0;
        expect(await send("https://own.hooks.test/in"), `${shape} ${a}`).toEqual(refused("not_listed"));
        expect(await send(`https://${host(a)}/in`), `${shape} ${a} literal`).toEqual(refused("not_listed"));
        expect(net.dials, `${shape} ${a}: no dial unlisted`).toEqual([]);
        await send("https://own.hooks.test/in", true);
        await send(`https://${host(a)}/in`, true);
        expect(net.dials.map((d) => d.address), `${shape} ${a}: dialled when listed`).toEqual([a, a]);
      }
    }
  });

  it("loopback stays never, listed or not, also when this machine names it as one of its interfaces", () => {
    __setOwnInterfacesForTests(() => [...NATIVE]);
    for (const a of ["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1", "::127.0.0.1", "64:ff9b::7f00:1"]) {
      expect(refusalOf(a, false, 443), a).toBe("never");
      expect(refusalOf(a, true, 443), `${a}, listed`).toBe("never");
    }
  });

  it("an IPv6 form that carries an own address is judged as that address; an ISATAP form of an own private address stays never", () => {
    __setOwnInterfacesForTests(() => [...NATIVE]);
    // 192.168.77.5 is c0a8:4d05; 81.2.69.10 (no mask: only the own rule makes it this machine) is 5102:450a.
    for (const a of ["::ffff:192.168.77.5", "::ffff:0:192.168.77.5", "::192.168.77.5", "64:ff9b::c0a8:4d05", "::ffff:81.2.69.10", "64:ff9b::5102:450a", "2a02:1810::5efe:81.2.69.10"]) {
      expect(refusalOf(a, false, 443), a).toBe("not_listed");
      expect(refusalOf(a, true, 443), `${a}, listed`).toBeNull();
    }
    for (const a of ["2a02:1810::5efe:192.168.77.5", "2a02:1810::200:5efe:192.168.77.5"]) {
      expect(refusalOf(a, true, 443), `${a}, listed`).toBe("never");
    }
  });

  it("never at a port where an edge of this process listens on that address or on all addresses; at another port it is called", async () => {
    __setOwnInterfacesForTests(() => [...NATIVE]);
    __setListenersForTests([
      { address: "0.0.0.0", port: 8443 },
      { address: "::", port: 9443 },
      { address: "192.168.77.5", port: 7443 },
    ]);
    for (const a of OWN_NATIVE) {
      expect(refusalOf(a, true, 8443), `${a}:8443 (0.0.0.0)`).toBe("never");
      expect(refusalOf(a, true, 9443), `${a}:9443 (::)`).toBe("never");
      expect(refusalOf(a, true, 443), `${a}:443`).toBeNull();
    }
    expect(refusalOf("192.168.77.5", true, 7443)).toBe("never"); // the exact address an edge is bound to
    expect(refusalOf("2a02:1810:0:1::10", true, 7443)).toBeNull(); // another own address at that port
    for (const a of ["::ffff:192.168.77.5", "64:ff9b::c0a8:4d05", "2a02:1810::5efe:81.2.69.10", "::ffff:81.2.69.10"]) {
      expect(refusalOf(a, true, 8443), `${a}:8443`).toBe("never");
      expect(refusalOf(a, true, 9443), `${a}:9443`).toBe("never");
    }
    expect(refusalOf("::ffff:192.168.77.5", true, 7443)).toBe("never");
    // Another machine at an edge's port is not that edge.
    expect(refusalOf(PUBLIC_A, false, 8443)).toBeNull();
    expect(refusalOf("192.168.77.6", true, 8443)).toBeNull();
    // Through the sender: a listed name that answers an own address at an edge's port is never dialled.
    net.answer("own.hooks.test", ["192.168.77.5"]);
    expect(await send("https://own.hooks.test:8443/in", true)).toEqual(refused("never"));
    expect(await send("https://[2a02:1810:0:1::10]:9443/in", true)).toEqual(refused("never"));
    expect(net.dials).toEqual([]);
  });
});

describe("Postern's own admin API is never reached", () => {
  it("by loopback, by this machine's address at the edge's port, by a name for either, by a carried form, by a redirect, or by a listed origin: the REST app counts zero", async () => {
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
    net.ownLoopback(port); // a wrong dial to loopback would reach the real admin app, and be counted
    try {
      // 1. As the npm install: the app on loopback, and here as another process's edge (not recorded), so that
      // only the loopback rule stands between a callback and it.
      __setOwnInterfacesForTests(() => [...NATIVE]);
      net.answer("admin.hooks.test", ["127.0.0.1"]);
      net.answer("admin6.hooks.test", ["::1"]);
      for (const [text, listed] of [
        [`https://127.0.0.1:${port}/api/agents`, false],
        [`https://127.0.0.1:${port}/api/agents`, true],
        [`https://[::ffff:127.0.0.1]:${port}/api/agents`, true],
        [`https://admin.hooks.test:${port}/api/agents`, false],
        [`https://admin.hooks.test:${port}/api/agents`, true],
        [`https://admin6.hooks.test:${port}/api/agents`, true],
      ] as const) {
        expect(await send(text, listed), `${text} ${listed}`).toEqual(refused("never"));
      }
      expect(net.dials).toEqual([]);
      // 2. As an image, or a checkout with a bind setting: the app listens on all addresses, so every own
      // address reaches it (routed here as the kernel would), and only the edge-port rule stands between.
      __setListenersForTests([
        { address: "0.0.0.0", port },
        { address: "::", port },
      ]);
      for (const [shape, ifaces, own] of [["native", NATIVE, OWN_NATIVE], ["container", CONTAINER, ["172.17.0.2"]]] as const) {
        __setOwnInterfacesForTests(() => [...ifaces]);
        for (const a of own) {
          net.route(a, port);
          net.answer("mine.hooks.test", [a]);
          expect(await send(`https://${host(a)}:${port}/api/agents`, true), `${shape} ${a}`).toEqual(refused("never"));
          expect(await send(`https://mine.hooks.test:${port}/api/agents`, true), `${shape} name for ${a}`).toEqual(refused("never"));
        }
      }
      __setOwnInterfacesForTests(() => [...NATIVE]);
      for (const a of ["::ffff:192.168.77.5", "2a02:1810::5efe:81.2.69.10"]) {
        net.route(a, port);
        expect(await send(`https://[${a}]:${port}/api/agents`, true), a).toEqual(refused("never"));
      }
      expect(net.dials).toEqual([]);
      // 3. A redirect to the app is never followed.
      __setListenersForTests(null);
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

describe("the system resolver, for a listed origin", () => {
  it("a lookup that never comes back ends at the attempt's limit; no more than a few are ever left on the resolver's threads", async () => {
    __setAttemptMsForTests(200);
    net.hangingLookups.add("hang.hooks.test");
    const stuck = await Promise.all(Array.from({ length: LOOKUPS_AT_ONCE }, () => send("https://hang.hooks.test/in", true)));
    expect(stuck).toEqual(Array(LOOKUPS_AT_ONCE).fill({ error: "timeout" }));
    expect(net.lookupCalls.get("hang.hooks.test")).toBe(LOOKUPS_AT_ONCE);
    // Those threads are still taken: the next listed lookup is not started at all.
    const t0 = Date.now();
    expect(await send("https://c.hooks.test/in", true)).toEqual({ error: "timeout" });
    expect(Date.now() - t0).toBeLessThan(100);
    expect(net.lookupCalls.get("c.hooks.test")).toBeUndefined();
    // An unlisted name uses the DNS query, which is cancelled by the deadline: not held by them.
    net.answer("hooks.test", [PUBLIC_A]);
    expect(await send("https://hooks.test/in")).toMatchObject({ status: 200 });
    // When the threads come back, a listed lookup is made again.
    net.endHangingLookups();
    await new Promise((r) => setTimeout(r, 10));
    net.answer("c.hooks.test", [PUBLIC_A]);
    expect(await send("https://c.hooks.test/in", true)).toMatchObject({ status: 200 });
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
    __setAttemptMsForTests(800);
    receiver.behave = (_s, res) => {
      res.writeHead(200);
      const t = setInterval(() => (res.writableEnded ? clearInterval(t) : res.write("x")), 1_000);
      res.on("close", () => clearInterval(t));
    };
    net.answer("slow.hooks.test", [PUBLIC_A]);
    const t0 = Date.now();
    expect(await send("https://slow.hooks.test/in")).toEqual({ error: "timeout" });
    expect(Date.now() - t0).toBeLessThan(1_800);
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

  it("two pools that never take from each other: deliveries 2 per key, 2 per origin, 8 in all; verifications 2 per key and nothing shared", async () => {
    __setAttemptMsForTests(800);
    const held: (() => void)[] = [];
    const take = (pool: "verify" | "deliver", key: string, origin: string) => {
      const t = takeSlot(pool, key, origin);
      if (typeof t === "function") held.push(t);
      return t;
    };
    expect(typeof take("deliver", "key-a", "https://a1.hooks.test")).toBe("function");
    expect(typeof take("deliver", "key-a", "https://a2.hooks.test")).toBe("function");
    expect(take("deliver", "key-a", "https://a3.hooks.test")).toBe("key"); // its own limit
    expect(typeof take("deliver", "key-b", "https://a1.hooks.test")).toBe("function");
    expect(take("deliver", "key-c", "https://a1.hooks.test")).toBe("wait"); // the origin is full: wait, not refused
    for (let i = 0; callsInFlight("deliver").total < CALLS_PER_PROCESS; i++) take("deliver", `key-${i}`, `https://o${i}.hooks.test`);
    expect(take("deliver", "key-z", "https://z.hooks.test")).toBe("wait"); // the process is full: wait
    // The deliveries' pool full: a verification is not touched by it, nor by other keys' verifications.
    expect(typeof take("verify", "key-a", "https://a1.hooks.test")).toBe("function");
    expect(typeof take("verify", "key-a", "https://a1.hooks.test")).toBe("function");
    expect(take("verify", "key-a", "https://a1.hooks.test")).toBe("key");
    for (let i = 0; i < 40; i++) expect(typeof take("verify", `key-v${i}`, "https://a1.hooks.test")).toBe("function");
    expect(callsInFlight("verify").total).toBe(42); // no total across keys, on purpose (ADR 0035)
    expect(callsInFlight("deliver").total).toBe(CALLS_PER_PROCESS);
    for (const h of held) h();
    expect(CALLS_PER_KEY).toBe(2);
    expect(CALLS_PER_ORIGIN).toBe(2);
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

describe("the callback mark and the body, on the sender's own request", () => {
  // MUTATIONS: drop the user agent, or let a caller's header replace it → RED; let an empty body or `{}`
  // through → RED (the REST edge takes those two on a route that reads no body).
  it("every request carries the sender's user agent, which no caller's header replaces", async () => {
    net.answer("a.hooks.test", [PUBLIC_A]);
    await post({ url: url("https://a.hooks.test/in"), listed: false }, { "user-agent": "invented/1.0", "User-Agent": "invented/2.0" }, '{"type":"invented"}');
    expect(receiver.seen).toHaveLength(1);
    expect(receiver.seen[0].headers["user-agent"]).toBe(CALLBACK_USER_AGENT);
    expect(carriesCallbackMark(receiver.seen[0].headers)).toBe(true);
  });

  it("never sends an empty body or exactly {}: it refuses before any lookup or dial", async () => {
    net.answer("a.hooks.test", [PUBLIC_A]);
    for (const body of ["", "{}"]) {
      await expect(post({ url: url("https://a.hooks.test/in"), listed: false }, {}, body), JSON.stringify(body)).rejects.toThrow(/never empty/);
    }
    expect(net.resolvesOf("a.hooks.test")).toBe(0);
    expect(net.dials).toEqual([]);
    expect(receiver.seen).toEqual([]);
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
