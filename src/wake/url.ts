// The callback URL an agent names (design note §8). `https` only, always: also for an origin the person
// listed. No credentials in it. The path may carry a token of the receiver's, so outside the saved
// request itself only the origin is ever shown, logged or audited.

/** The most characters a callback URL may have. */
export const MAX_URL_CHARS = 2_048;

export interface CallbackUrl {
  /** The URL as Postern calls it (serialized by the URL standard, without a fragment). */
  href: string;
  /** `https://host:port` as the URL standard serializes an origin (the default port is left out). */
  origin: string;
  /** The host as the URL standard serializes it: a lower-case name, a dotted IPv4, or `[v6]`. */
  host: string;
  /** The host without brackets: the name to resolve, or the literal address. */
  hostname: string;
  port: number;
  /** The path and the query, as sent in the request line. */
  path: string;
  /** The host is a literal address, not a name. */
  literal: boolean;
}

/** Why a callback URL is refused: said to the agent as an invalid argument, with these words only. */
export type UrlRefusal = "not_https" | "credentials" | "malformed";

export function parseCallbackUrl(text: unknown): CallbackUrl | UrlRefusal {
  if (typeof text !== "string" || text.length === 0 || text.length > MAX_URL_CHARS) return "malformed";
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return "malformed";
  }
  if (u.protocol !== "https:") return "not_https";
  if (u.username !== "" || u.password !== "") return "credentials";
  if (u.hostname === "") return "malformed";
  u.hash = "";
  const hostname = u.hostname.startsWith("[") ? u.hostname.slice(1, -1) : u.hostname;
  const literal = u.hostname.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname);
  return {
    href: u.href,
    origin: u.origin,
    host: u.host,
    hostname,
    port: u.port === "" ? 443 : Number(u.port),
    path: `${u.pathname}${u.search}`,
    literal,
  };
}

/** The origin of a URL for the audit and the Console: never the path. "invalid" when it has none. */
export function originOf(text: unknown): string {
  const u = parseCallbackUrl(text);
  return typeof u === "string" ? "invalid" : u.origin;
}
