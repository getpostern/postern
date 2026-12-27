// Which addresses Postern may call when an agent named the callback (ADR 0046 decision 6 and its addendum of
// 27 December 2026; docs/specs/an-agent-on-the-same-machine-is-told.design.md §2).
//
// Three classes, decided on the address itself, never on the name:
//   - public: may be called.
//   - private (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7): only for an origin the person listed
//     (src/wake/settings.ts), for that name and port only.
//   - never: loopback, unspecified, link-local (cloud metadata lives there), multicast, broadcast and the
//     reserved ranges, documentation and benchmarking ranges, and the transition prefixes that carry an IPv4
//     address (an IPv4-mapped, IPv4-compatible, IPv4-translated, NAT64 or ISATAP address is judged by what
//     it carries; 6to4, Teredo and local-use NAT64 are never allowed). No setting allows these.
//   - the home network: an address in a prefix that is on-link for one of this machine's interfaces is
//     treated like a private range (only for a listed origin). What this cannot know: a network behind
//     another router, or this host's public address on an interface it does not have.
//   - this machine: an address that one of its interfaces holds, and that is not loopback, is treated like
//     a private range too (only for a listed origin), but it is NEVER called at a port where one of the
//     edges of this Postern process listens on that address or on all addresses (src/gateway/listeners.ts):
//     Postern's admin API has no sign-in. A proxy on this machine that forwards to an edge is refused by
//     the edge itself, on the callback mark (src/gateway/callback-mark.ts).
//
// Only literal addresses come here: the caller resolves a name first and judges every address it got.

import { networkInterfaces } from "node:os";
import { ownListeners } from "../gateway/listeners.js";

export type AddressClass = "public" | "private" | "never";

/**
 * Why the rules refuse an address, for the person only (the Console and the audit; never an agent, which is
 * told `connection_refused` as for a closed port). `not_listed`: private, the home network or this machine,
 * and its origin is not listed. `never`: a class that is never called, or a port of Postern's own edges.
 */
export type RuleRefusal = "not_listed" | "never";

const OCTET = String.raw`(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const IPV4 = new RegExp(String.raw`^${OCTET}\.${OCTET}\.${OCTET}\.${OCTET}$`);
const HEX_GROUP = /^[\da-f]{1,4}$/i;

/** A dotted IPv4 address as a number; undefined for anything else (no short, octal or hex forms here). */
export function parseIpv4(text: string): bigint | undefined {
  const m = IPV4.exec(text);
  if (!m) return undefined;
  let v = 0n;
  for (const o of m.slice(1)) v = (v << 8n) | BigInt(o);
  return v;
}

function groupsOf(part: string, last: boolean): number[] | undefined {
  if (part === "") return [];
  const pieces = part.split(":");
  const out: number[] = [];
  for (const [i, p] of pieces.entries()) {
    if (HEX_GROUP.test(p)) {
      out.push(Number.parseInt(p, 16));
      continue;
    }
    const v4 = last && i === pieces.length - 1 ? parseIpv4(p) : undefined;
    if (v4 === undefined) return undefined;
    out.push(Number(v4 >> 16n), Number(v4 & 0xffffn));
  }
  return out;
}

/** An IPv6 address as a number (a zone is dropped); undefined when it is not one. */
export function parseIpv6(text: string): bigint | undefined {
  const halves = text.split("%", 1)[0].split("::");
  if (halves.length > 2) return undefined;
  const head = groupsOf(halves[0], halves.length === 1);
  const tail = halves.length === 2 ? groupsOf(halves[1], true) : [];
  if (head === undefined || tail === undefined) return undefined;
  const zeros = 8 - head.length - tail.length;
  if (halves.length === 1 ? zeros !== 0 : zeros < 1) return undefined;
  let v = 0n;
  for (const g of [...head, ...Array.from({ length: halves.length === 2 ? zeros : 0 }, () => 0), ...tail]) v = (v << 16n) | BigInt(g);
  return v;
}

type Block = { prefix: bigint; shift: bigint };
function block(cidr: string, bits: bigint, parse: (s: string) => bigint | undefined): Block {
  const [a, len] = cidr.split("/");
  const v = parse(a);
  if (v === undefined) throw new Error(`bad block ${cidr}`);
  const shift = bits - BigInt(len);
  return { prefix: v >> shift, shift };
}
const within = (v: bigint, blocks: Block[]): boolean => blocks.some((b) => v >> b.shift === b.prefix);
const v4 = (cidrs: string[]) => cidrs.map((c) => block(c, 32n, parseIpv4));
const v6 = (cidrs: string[]) => cidrs.map((c) => block(c, 128n, parseIpv6));

/** IPv4 ranges a listed origin may reach. */
const V4_PRIVATE = v4(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"]);
/** IPv4 ranges never called (IANA special-purpose, less the private ones above). */
const V4_NEVER = v4([
  "0.0.0.0/8", // this network, unspecified
  "127.0.0.0/8", // loopback
  "169.254.0.0/16", // link-local, cloud metadata
  "192.0.0.0/24", // protocol assignments
  "192.0.2.0/24", // documentation
  "192.88.99.0/24", // 6to4 relay
  "198.18.0.0/15", // benchmarking
  "198.51.100.0/24", // documentation
  "203.0.113.0/24", // documentation
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved, broadcast
]);
const V6_PRIVATE = v6(["fc00::/7"]);
const V6_NEVER = v6([
  "::/128", // unspecified
  "::1/128", // loopback
  "64:ff9b:1::/48", // local-use NAT64: the IPv4 address it carries cannot be judged
  "100::/64", // discard
  "2001::/23", // IETF protocol assignments, Teredo
  "2001:db8::/32", // documentation
  "2002::/16", // 6to4: carries an IPv4 address
  "3fff::/20", // documentation
  "5f00::/16", // segment routing
  "fe80::/10", // link-local
  "fec0::/10", // site-local (deprecated)
  "ff00::/8", // multicast
]);
/**
 * IPv6 prefixes that carry an IPv4 address in their last 32 bits: judged by that address. IPv4-mapped,
 * IPv4-compatible, IPv4-translated (SIIT) and the well-known NAT64 prefix. (6to4, Teredo and local-use NAT64
 * are never called at all, above; an ISATAP interface id is judged by the IPv4 address it carries, below.)
 */
const V6_EMBEDS_V4 = v6(["::ffff:0:0/96", "::/96", "::ffff:0:0:0/96", "64:ff9b::/96"]);
/** An ISATAP interface id (`0:5efe` or `200:5efe` before the last 32 bits), in any prefix. */
const isIsatap = (b: bigint): boolean => {
  const mid = (b >> 32n) & 0xffffffffn;
  return mid === 0x00005efen || mid === 0x02005efen;
};

/**
 * Cloud metadata and host-agent addresses, never called, also for a listed origin: some sit in ranges that
 * can otherwise be listed (Alibaba's in 100.64/10, AWS's and Google's IPv6 ones in fc00::/7, Azure's host
 * address in public space).
 */
const METADATA = new Set(
  [
    "169.254.169.254", // AWS, Azure, Google, OpenStack, DigitalOcean, Oracle, Hetzner, and others
    "169.254.170.2", // AWS container credentials
    "169.254.0.23", // Tencent
    "100.100.100.200", // Alibaba
    "168.63.129.16", // Azure host (wire server)
    "192.0.0.192", // Oracle
    "fd00:ec2::254", // AWS, IPv6
    "fd20:ce::254", // Google, IPv6
  ].map((a) => {
    const v = parseIpv4(a);
    return v !== undefined ? `4:${v}` : `6:${parseIpv6(a)}`;
  }),
);

/** Whether `ip` is one of the cloud metadata and host addresses above (for words only: `mayConnect` decides). */
export function isMetadataAddress(ip: string): boolean {
  const c = canonicalAddress(ip);
  return c !== undefined && METADATA.has(c);
}

function classOfV4(n: bigint): AddressClass {
  if (METADATA.has(`4:${n}`)) return "never";
  if (within(n, V4_NEVER)) return "never";
  if (within(n, V4_PRIVATE)) return "private";
  return "public";
}

/** The class of one literal address, without regard to this machine's own interfaces. */
export function classOfAddress(ip: string): AddressClass {
  const a = parseIpv4(ip);
  if (a !== undefined) return classOfV4(a);
  const b = parseIpv6(ip);
  if (b === undefined) return "never"; // not an address Postern can judge: never called
  if (within(b, V6_EMBEDS_V4)) return classOfV4(b & 0xffffffffn);
  if (METADATA.has(`6:${b}`)) return "never";
  if (within(b, V6_NEVER)) return "never";
  if (isIsatap(b) && classOfV4(b & 0xffffffffn) !== "public") return "never";
  if (within(b, V6_PRIVATE)) return "private";
  return "public";
}

/** The canonical text of an address, so that two spellings of one address compare equal. */
export function canonicalAddress(ip: string): string | undefined {
  const a = parseIpv4(ip);
  if (a !== undefined) return `4:${a}`;
  const b = parseIpv6(ip);
  if (b === undefined) return undefined;
  if (within(b, V6_EMBEDS_V4)) return `4:${b & 0xffffffffn}`;
  return `6:${b}`;
}

/** One of this machine's interface addresses, with its prefix length (the interface's own mask). */
export interface OwnInterface {
  address: string;
  cidr: string | null;
}

let ownCache: { at: number; set: Set<string>; links: { v6: boolean; prefix: bigint; shift: bigint }[] } | null = null;
let ownSeam: (() => OwnInterface[]) | null = null;

/** Test seam: this machine's own interfaces (null: read them). */
export function __setOwnInterfacesForTests(f: (() => OwnInterface[]) | null): void {
  ownSeam = f;
  ownCache = null;
}

function readOwn(): NonNullable<typeof ownCache> {
  const now = performance.now();
  if (ownCache && now - ownCache.at < 60_000) return ownCache;
  const list: OwnInterface[] = ownSeam
    ? ownSeam()
    : Object.values(networkInterfaces())
        .flat()
        .filter((i): i is NonNullable<typeof i> => !!i)
        .map((i) => ({ address: i.address, cidr: i.cidr }));
  const set = new Set<string>();
  const links: NonNullable<typeof ownCache>["links"] = [];
  for (const i of list) {
    const c = canonicalAddress(i.address);
    if (c) set.add(c);
    // The prefix that is on-link for this interface: the home network, from the interface's own mask.
    const bits = i.cidr ? Number(i.cidr.split("/")[1]) : NaN;
    const v4 = parseIpv4(i.address);
    const v6addr = v4 === undefined ? parseIpv6(i.address) : undefined;
    if (v4 !== undefined && bits >= 0 && bits <= 32) links.push({ v6: false, prefix: v4 >> BigInt(32 - bits), shift: BigInt(32 - bits) });
    else if (v6addr !== undefined && bits >= 0 && bits <= 128) links.push({ v6: true, prefix: v6addr >> BigInt(128 - bits), shift: BigInt(128 - bits) });
  }
  ownCache = { at: now, set, links };
  return ownCache;
}

/** Every address of this machine's own interfaces, read again at most once a minute. */
export function ownAddresses(): Set<string> {
  return readOwn().set;
}

/** Whether `ip` lies in a prefix that is on-link for one of this machine's interfaces (the home network). */
export function onLink(ip: string): boolean {
  const links = readOwn().links;
  const a = parseIpv4(ip);
  const b = a === undefined ? parseIpv6(ip) : undefined;
  const v4 = a ?? (b !== undefined && within(b, V6_EMBEDS_V4) ? b & 0xffffffffn : undefined);
  if (v4 !== undefined) return links.some((l) => !l.v6 && v4 >> l.shift === l.prefix);
  if (b === undefined) return false;
  return links.some((l) => l.v6 && b >> l.shift === l.prefix);
}

/** The IPv4 address an IPv6 form carries (mapped, compatible, translated, NAT64, ISATAP), as text. */
function carriedV4(ip: string): string | undefined {
  if (parseIpv4(ip) !== undefined) return undefined;
  const b = parseIpv6(ip);
  if (b === undefined || !(within(b, V6_EMBEDS_V4) || isIsatap(b))) return undefined;
  const n = Number(b & 0xffffffffn);
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

/** The two canonical forms an edge bound to "all addresses" reports (`0.0.0.0`, `::`); each covers both families. */
const ALL_ADDRESSES = new Set([canonicalAddress("0.0.0.0"), canonicalAddress("::")]);

/**
 * Whether `ip`:`port` is where an edge of THIS process listens: an edge bound to exactly that address, or one
 * bound to all addresses when `ip` is an address of this machine.
 */
export function isOwnEdge(ip: string, port: number): boolean {
  const c = canonicalAddress(ip);
  if (c === undefined) return false;
  return ownListeners().some((l) => {
    if (l.port !== port) return false;
    const bound = canonicalAddress(l.address);
    return ALL_ADDRESSES.has(bound) ? ownAddresses().has(c) : bound === c;
  });
}

/** Whether `ip`, or the IPv4 address an IPv6 form of it carries, is held by one of this machine's interfaces. */
export function isThisMachine(ip: string): boolean {
  const c = canonicalAddress(ip);
  if (c !== undefined && ownAddresses().has(c)) return true;
  const v4 = carriedV4(ip);
  return v4 !== undefined && isThisMachine(v4);
}

/**
 * Why Postern may not connect to `ip`:`port` for a callback, or null when it may. `listed`: the callback's
 * origin is on the person's list of private origins. Loopback, link-local, metadata, unspecified, multicast,
 * the reserved ranges and a port of this process's own edges are refused whatever the list says.
 */
export function refusalOf(ip: string, listed: boolean, port: number): RuleRefusal | null {
  // An IPv4 address carried in an IPv6 form is judged in full as itself too: its class, this machine's own
  // addresses and edges, and the on-link prefixes.
  const v4 = carriedV4(ip);
  if (v4 !== undefined) {
    const carried = refusalOf(v4, listed, port);
    if (carried !== null) return carried;
  }
  if (canonicalAddress(ip) === undefined) return "never";
  const k = classOfAddress(ip);
  if (k === "never") return "never";
  if (isOwnEdge(ip, port)) return "never";
  // This machine, and the home network as this machine sees it (an on-link prefix of any interface, IPv4 or
  // IPv6, a global IPv6 /64 included: a home device's global address is shielded from outside, reachable
  // from inside): only for a listed origin, like a private range.
  if (k === "private" || isThisMachine(ip) || onLink(ip)) return listed ? null : "not_listed";
  return null;
}

/** Whether Postern may connect to `ip`:`port` for a callback (see `refusalOf`). */
export function mayConnect(ip: string, listed: boolean, port: number): boolean {
  return refusalOf(ip, listed, port) === null;
}
