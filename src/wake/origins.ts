// The person's list of private callback origins, as the Console sets it (design note §8, §17; and
// docs/specs/an-agent-on-the-same-machine-is-told.design.md §5). An origin on the list may resolve to a private
// address, the home network or this machine; nothing else changes for it. The list is read again at every
// call (src/wake/settings.ts `listedOrigins`), and the address rules of every call (src/wake/address.ts
// `refusalOf`) refuse loopback, link-local, metadata, unspecified, multicast, reserved addresses and the ports
// of this process's own edges whatever the list says.
//
// What this file adds is the check at the moment of saving, so that the person learns at once, in a
// sentence: that an entry can never be called (plain http, anything but an origin, `localhost`, a literal
// address that the rules refuse even for a listed origin, or a name whose addresses include one); and that an
// entry is THIS COMPUTER, which is stored only once the person has confirmed it, because any program that
// answers there can then be called. The decision is always the address rules'; the words only name it. A name
// that does not resolve now is kept: the check at each call decides, as it always does. An entry already on
// the list is kept as it is, unchecked: one listed while its address was not this machine's own (a move from
// the container install) stays listed and is honoured, with no new confirmation.

import { pool } from "../db.js";
import { canonicalAddress, isMetadataAddress, isOwnEdge, isThisMachine, mayConnect, parseIpv4, parseIpv6 } from "./address.js";
import { lookupListed } from "./sender.js";
import { rejudgeRefusedByRule } from "./rejudge.js";
import { MAX_URL_CHARS, parseCallbackUrl } from "./url.js";

/** The most origins the list may hold. */
export const MAX_PRIVATE_ORIGINS = 32;
/** How long one save waits, in all, for the system resolver to answer for its new entries. */
export const SAVE_LOOKUP_MS = 2_000;

/** Names that are this machine by their name alone (RFC 6761, and the usual hosts-file aliases). */
const LOOPBACK_NAMES = new Set(["localhost", "localhost.localdomain", "localhost6", "localhost6.localdomain6", "ip6-localhost", "ip6-loopback"]);

/** A refused entry: the sentence the Console shows, verbatim. */
export class OriginRefusal extends Error {
  override name = "OriginRefusal";
}

/** An entry that is this computer, not yet confirmed by the person: it is not stored. */
export interface ThisComputer {
  origin: string;
  address: string;
}

/** New entries that are this computer, which the person has not confirmed: nothing was stored. */
export class OriginsNeedConfirmation extends Error {
  override name = "OriginsNeedConfirmation";
  constructor(readonly entries: ThisComputer[]) {
    const first = entries[0];
    super(
      `${first.origin} is this computer (${first.address}). Name it in "confirmed" to list it. ` +
        "Any agent with a key can then have it called, at any path.",
    );
  }
}

/** An entry as the sentence quotes it: never longer than a line. */
const quoted = (text: string): string => (text.length > 80 ? `${text.slice(0, 77)}...` : text);

/**
 * Why `mayConnect` refuses an address even for a listed origin, in words. Only called once it has refused;
 * it never decides anything. The range a reader would recognise comes first (this machine's loopback is
 * also one of its own addresses), then this machine's other addresses, then the rest.
 */
function refusedAs(ip: string, port: number): string {
  const v6 = parseIpv4(ip) === undefined ? parseIpv6(ip) : undefined;
  if (v6 !== undefined) {
    if (v6 === 1n) return "this machine (loopback)";
    if (v6 === 0n) return "the unspecified address";
    if (v6 >> 118n === 0x3fan) return "a link-local address, where cloud metadata lives";
    if (v6 >> 120n === 0xffn) return "a multicast address";
  }
  const c = canonicalAddress(ip);
  // An IPv4 address, or one an IPv6 form carries: judged as itself, as `mayConnect` judges it.
  const v4 = c?.startsWith("4:") ? BigInt(c.slice(2)) : undefined;
  if (v4 !== undefined) {
    const top = Number(v4 >> 24n);
    if (top === 127) return "this machine (loopback)";
    if (top === 0) return "the unspecified address";
    if (v4 >> 16n === 0xa9fen) return "a link-local address, where cloud metadata lives";
    if (top >= 224 && top < 240) return "a multicast address";
  }
  if (isMetadataAddress(ip)) return "a cloud metadata address";
  if (isOwnEdge(ip, port)) return `Postern's own port on this computer`;
  return "a reserved address";
}

const NEVER_CALLED = "Postern never calls one, listed or not.";

/**
 * The addresses of a listed name, through the sender's own bounded system lookup, by `deadline` (a time on
 * `performance.now()`): a lookup that cannot start or does not answer in time refuses the entry with a
 * sentence the person can act on. A name with no address is kept: the check at each call decides.
 */
async function addressesBy(name: string, origin: string, deadline: number): Promise<string[]> {
  const pending = lookupListed(name);
  if (pending === null) throw new OriginRefusal(`Postern is still waiting for other name lookups, so ${origin} could not be checked. Try again in a minute.`);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, deadline - performance.now()));
    timer.unref?.();
  });
  try {
    const got = await Promise.race([pending.catch(() => [] as string[]), late]);
    if (got === null) throw new OriginRefusal(`The name of ${origin} did not answer in time, so it could not be checked. Check the name, or try again.`);
    return got;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One entry, checked: the origin as the URL standard serializes it (a trailing `/` and the default port
 * dropped) and the address of this computer it is, if it is one; or an OriginRefusal with the sentence that
 * says why it cannot be listed. `deadline`: when the save stops waiting for name lookups (a time on
 * `performance.now()`).
 */
export async function checkPrivateOrigin(entry: unknown, deadline = performance.now() + SAVE_LOOKUP_MS): Promise<CheckedOrigin> {
  if (typeof entry !== "string" || entry.trim() === "") throw new OriginRefusal("Each origin must be an address, such as https://hooks.example.com:8443.");
  const text = entry.trim();
  if (text.length > MAX_URL_CHARS) throw new OriginRefusal("This origin is too long to be an address.");
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new OriginRefusal(`"${quoted(text)}" is not an address. Write it as https://host:port.`);
  }
  if (u.protocol === "http:") throw new OriginRefusal(`${quoted(text)} is plain http. Postern calls only https addresses, listed or not.`);
  if (u.protocol !== "https:") throw new OriginRefusal(`"${quoted(text)}" is not an https address. Write it as https://host:port.`);
  if (u.username !== "" || u.password !== "") throw new OriginRefusal("List the origin only, with no user name or password in it.");
  if (u.pathname !== "/" || u.search !== "" || u.hash !== "" || /[?#]/.test(text)) {
    throw new OriginRefusal(`List the origin only, with no path or query: ${quoted(u.origin)}.`);
  }
  const parsed = parseCallbackUrl(`${u.origin}/`);
  if (typeof parsed === "string") throw new OriginRefusal(`"${quoted(text)}" is not an address. Write it as https://host:port.`);
  const name = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!parsed.literal && name.includes("*")) {
    throw new OriginRefusal(`${quoted(parsed.origin)} is a pattern. Patterns are not supported: list each exact origin, such as https://nas.home.example.com:8443.`);
  }
  if (!parsed.literal && (LOOPBACK_NAMES.has(name) || name.endsWith(".localhost"))) {
    throw new OriginRefusal(`${parsed.origin} is this machine. ${NEVER_CALLED}`);
  }
  const port = parsed.port;
  if (parsed.literal) {
    if (!mayConnect(parsed.hostname, true, port)) throw new OriginRefusal(`${parsed.origin} is ${refusedAs(parsed.hostname, port)}. ${NEVER_CALLED}`);
    return { origin: parsed.origin, thisComputer: isThisMachine(parsed.hostname) ? parsed.hostname : null };
  }
  let thisComputer: string | null = null;
  for (const a of await addressesBy(parsed.hostname, parsed.origin, deadline)) {
    if (!mayConnect(a, true, port)) throw new OriginRefusal(`${parsed.origin} resolves to ${a}, ${refusedAs(a, port)}. ${NEVER_CALLED}`);
    if (thisComputer === null && isThisMachine(a)) thisComputer = a;
  }
  return { origin: parsed.origin, thisComputer };
}

/** An entry as checked: its origin, and the address of this computer it is (or resolves to), if any. */
export interface CheckedOrigin {
  origin: string;
  thisComputer: string | null;
}

/**
 * The listed entries that are this computer NOW, each with the address that makes it so, in list order. A
 * listed name is trusted by its text: an entry listed while its address was another machine's (a move from
 * the container install) is called with no new confirmation once its address is this computer's, so the
 * person is shown it here. Looked up when the list is read, one at a time, on the sender's own bounded
 * system lookup, within SAVE_LOOKUP_MS in all; a lookup that cannot start, fails or is late marks nothing,
 * and the list is answered all the same.
 */
export async function thisComputerNow(origins: readonly string[]): Promise<ThisComputer[]> {
  const deadline = performance.now() + SAVE_LOOKUP_MS;
  const out: ThisComputer[] = [];
  for (const origin of origins) {
    const u = parseCallbackUrl(`${origin}/`);
    if (typeof u === "string") continue;
    if (u.literal) {
      if (isThisMachine(u.hostname)) out.push({ origin, address: u.hostname });
      continue;
    }
    const left = deadline - performance.now();
    if (left <= 0) break;
    const pending = lookupListed(u.hostname);
    if (pending === null) continue;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string[]>((resolve) => {
      timer = setTimeout(() => resolve([]), left);
      timer.unref?.();
    });
    const got = await Promise.race([pending.catch(() => [] as string[]), late]);
    clearTimeout(timer);
    const own = got.find((a) => isThisMachine(a));
    if (own !== undefined) out.push({ origin, address: own });
  }
  return out;
}

/** The list as stored, in order. */
export async function readPrivateOrigins(): Promise<string[]> {
  const r = await pool.query<{ private_origins: string[] }>(`select private_origins from wake_settings where id`);
  return r.rows[0]?.private_origins ?? [];
}

/** The origins the person confirmed as this computer, as the URL standard serializes them. */
function confirmedOrigins(confirmed: unknown): Set<string> {
  if (confirmed === undefined) return new Set();
  if (!Array.isArray(confirmed)) throw new OriginRefusal('Send the confirmed origins as {"confirmed": ["https://hooks.example.com:8443"]}.');
  const out = new Set<string>();
  for (const c of confirmed) {
    if (typeof c !== "string") continue;
    try {
      out.add(new URL(c.trim()).origin);
    } catch {
      // not an origin: confirms nothing
    }
  }
  return out;
}

/**
 * Replace the list. Entries already on it are kept as they are; each new one is checked (`checkPrivateOrigin`)
 * and the first refused one refuses the whole change, so the list is never half-saved. A new entry that is
 * this computer is stored only when `confirmed` names its origin; otherwise nothing is stored and
 * OriginsNeedConfirmation names every such entry. Returns the stored list and what changed, for the audit
 * (origins only: an origin carries no path).
 */
export async function replacePrivateOrigins(input: unknown, confirmed?: unknown): Promise<{ origins: string[]; added: string[]; removed: string[] }> {
  if (!Array.isArray(input)) throw new OriginRefusal('Send the list as {"origins": ["https://hooks.example.com:8443"]}.');
  if (input.length > MAX_PRIVATE_ORIGINS) throw new OriginRefusal(`At most ${MAX_PRIVATE_ORIGINS} origins can be listed.`);
  const yes = confirmedOrigins(confirmed);
  const current = await readPrivateOrigins();
  const next: string[] = [];
  const unconfirmed: ThisComputer[] = [];
  const deadline = performance.now() + SAVE_LOOKUP_MS;
  for (const entry of input) {
    let origin: string;
    if (typeof entry === "string" && current.includes(entry)) origin = entry;
    else {
      const checked = await checkPrivateOrigin(entry, deadline);
      origin = checked.origin;
      if (checked.thisComputer !== null && !yes.has(origin) && !unconfirmed.some((u) => u.origin === origin)) {
        unconfirmed.push({ origin, address: checked.thisComputer });
      }
    }
    if (!next.includes(origin)) next.push(origin);
  }
  if (unconfirmed.length > 0) throw new OriginsNeedConfirmation(unconfirmed);
  await pool.query(
    `insert into wake_settings (id, private_origins) values (true, $1)
     on conflict (id) do update set private_origins = excluded.private_origins`,
    [next],
  );
  const added = next.filter((o) => !current.includes(o));
  // A request that was refused only because its origin was not listed is told at once, not after its back-off,
  // and its word goes (src/wake/rejudge.ts). Only the origins just added are judged.
  await rejudgeRefusedByRule({ origins: added });
  return { origins: next, added, removed: current.filter((o) => !next.includes(o)) };
}
