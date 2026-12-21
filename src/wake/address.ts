// Which addresses Postern may call when an agent named the callback (ADR 0046 decision 6; design note §8).
//
// Three classes, decided on the address itself, never on the name:
//   - public: may be called.
//   - private (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7): only for an origin the person listed
//     (src/wake/settings.ts), for that name and port only.
//   - never: loopback, unspecified, link-local (cloud metadata lives there), multicast, broadcast and the
//     reserved ranges, documentation and benchmarking ranges, the transition prefixes that carry an IPv4
//     address (an IPv4-mapped, IPv4-compatible, NAT64, 6to4 or Teredo address is judged by what it
//     carries, and the prefixes that cannot be read are never allowed), and every address of this
//     machine's own interfaces (Postern's admin API trusts loopback and, in a container, listens on all
//     addresses). No setting allows these.
//
// Only literal addresses come here: the caller resolves a name first and judges every address it got.

import { networkInterfaces } from "node:os";

export type AddressClass = "public" | "private" | "never";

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
/** IPv6 prefixes that carry an IPv4 address in their last 32 bits: judged by that address. */
const V6_EMBEDS_V4 = v6(["::ffff:0:0/96", "::/96", "64:ff9b::/96"]);

function classOfV4(n: bigint): AddressClass {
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
  if (within(b, V6_NEVER)) return "never";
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

let ownCache: { at: number; set: Set<string> } | null = null;
let ownSeam: (() => string[]) | null = null;

/** Test seam: this machine's own addresses (null: read the interfaces). */
export function __setOwnAddressesForTests(f: (() => string[]) | null): void {
  ownSeam = f;
  ownCache = null;
}

/** Every address of this machine's own interfaces, read again at most once a minute. */
export function ownAddresses(): Set<string> {
  const now = Date.now();
  if (ownCache && now - ownCache.at < 60_000) return ownCache.set;
  const set = new Set<string>();
  const list = ownSeam
    ? ownSeam()
    : Object.values(networkInterfaces())
        .flat()
        .filter((i): i is NonNullable<typeof i> => !!i)
        .map((i) => i.address);
  for (const ip of list) {
    const c = canonicalAddress(ip);
    if (c) set.add(c);
  }
  ownCache = { at: now, set };
  return set;
}

/**
 * Whether Postern may connect to `ip` for a callback. `listed`: the callback's origin is on the person's
 * list of private origins. Loopback, link-local, metadata, unspecified, multicast, the reserved ranges and
 * this machine's own addresses are refused whatever the list says.
 */
export function mayConnect(ip: string, listed: boolean): boolean {
  const c = canonicalAddress(ip);
  if (c === undefined || ownAddresses().has(c)) return false;
  const k = classOfAddress(ip);
  if (k === "public") return true;
  if (k === "private") return listed;
  return false;
}
