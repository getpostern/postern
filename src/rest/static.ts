// Static-file serve for the built Console (apps/web/dist), mounted same-origin behind the REST edge
// so the SPA + the API share one origin (true one-place; the Console therefore issues RELATIVE
// requests and works at whatever address the browser reached it on). The OAuth redirect_uri is NOT
// derived from the inbound Host — it is pinned to PCI_PUBLIC_BASE_URL server-side (ADR 0014, ADR
// 0035 §D4). Path-traversal-safe: every request path is resolved against the
// root and rejected unless it stays inside it. Unknown extensionless paths SPA-fall-back to index.html
// so vue-router history routes resolve; a missing asset (has an extension) 404s rather than returning
// HTML. Pure Node http + fs — no framework, no body of secrets ever flows through here.
//
// DELIVERY (perf wave 2026-08, findings console-3 + console-2). Two properties on top of the serve:
//
//   1. CACHE LIFETIME. Vite emits content-hashed filenames under `assets/` (`index-39yvR1ZZ.js`), and
//      `fonts/` holds vendored binaries whose name IS their identity — both are safely immutable, so
//      they get a year and never come back. EVERYTHING ELSE — index.html above all, whether asked for
//      by name or reached through the SPA fallback — gets `no-cache`, because a stale shell after a
//      deploy is a correctness failure, not a perf trade. The hashed filenames do the busting; the
//      shell is what points at them, so the shell must always be revalidated.
//   2. CONTENT NEGOTIATION. The build precompresses text assets to `<file>.gz` siblings (see the
//      `postern-precompress` plugin in apps/web/vite.config.ts). When the client advertises gzip we
//      serve the sibling with `content-encoding: gzip` — zero runtime CPU and an exact
//      content-length. No sibling, or no gzip advertised, and the client gets identity bytes. Already
//      compressed types (woff2, png…) are never negotiated at all.
//
// Both carry validators (`etag` + `last-modified` off the stat already in hand) and answer 304, which
// is what makes the `no-cache` shell nearly free: a revalidation, not a re-download.

import type { IncomingMessage, ServerResponse } from "node:http";
import { createReadStream, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";

/** Minimal extension→content-type map for the assets a Vite build emits. */
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * The extensions worth negotiating an encoding for — text formats that gzip 3-6×. Deliberately the
 * SAME set the build precompresses (apps/web/vite.config.ts): a type outside it is either already
 * compressed (woff2, png, webp, jpg, gif, ico) or too small to pay for the `vary` split, and re-gzipping
 * a compressed binary spends bytes rather than saving them.
 */
const COMPRESSIBLE_EXTENSIONS = new Set([".html", ".js", ".mjs", ".css", ".json", ".map", ".svg", ".txt"]);

/** A year, in seconds — the immutable lifetime for the content-addressed half of the build. */
const ONE_YEAR_SECONDS = 31_536_000;

/** The one lifetime that can never be corrected in a client that already holds it. */
const IMMUTABLE = `public, max-age=${ONE_YEAR_SECONDS}, immutable`;

/**
 * The font BINARIES — not the whole `fonts/` directory. A woff2 is replaced by adding a file under a
 * new name, never by editing one, so its name is its identity. Its neighbours are not: `fonts/` also
 * ships README.md and the OFL licence texts, which are ordinary editable files under stable names,
 * and a year of `immutable` on a licence text means a correction can never reach anyone who loaded
 * the Console once. Reviewer's finding, 2026-08-14.
 */
const IMMUTABLE_FONT_EXTENSIONS = new Set([".woff2", ".woff", ".ttf", ".otf"]);

function contentTypeFor(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

/**
 * The freshness lifetime for a file, decided on where it sits in the BUILD, not on the request URL —
 * so the SPA fallback (which serves index.html for an arbitrary path) is judged as index.html.
 *
 * `assets/` is immutable wholesale because Vite content-hashes everything it emits there: the name
 * IS the content. `fonts/` is immutable only for the binaries (above). Everything else — the shell,
 * the favicon, a licence text — keeps a stable name over changing content, so it revalidates.
 */
function cacheControlFor(root: string, filePath: string): string {
  const [top] = relative(root, filePath).split(sep);
  if (top === "assets") return IMMUTABLE;
  if (top === "fonts" && IMMUTABLE_FONT_EXTENSIONS.has(extname(filePath).toLowerCase())) {
    return IMMUTABLE;
  }
  return "no-cache";
}

/**
 * Does the client actually want gzip? Parses `accept-encoding` properly rather than substring-matching
 * it: `gzip;q=0` is a REFUSAL, and a bare `*` is an acceptance. An explicit gzip entry beats `*`.
 */
function acceptsGzip(header: string | string[] | undefined): boolean {
  if (header === undefined) return false;
  const value = Array.isArray(header) ? header.join(",") : header;
  let wildcardQ: number | null = null;
  for (const part of value.split(",")) {
    const [tokenRaw, ...params] = part.split(";");
    const token = tokenRaw.trim().toLowerCase();
    if (token !== "gzip" && token !== "x-gzip" && token !== "*") continue;
    let q = 1;
    for (const p of params) {
      const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p);
      if (m !== null) {
        const parsed = Number(m[1]);
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (token === "*") {
      wildcardQ = q;
      continue;
    }
    return q > 0; // an explicit gzip entry is the answer, accepted or refused
  }
  return wildcardQ !== null && wildcardQ > 0;
}

/**
 * A validator for the representation actually being sent. size+mtime is enough here — these are build
 * artefacts, written once by a build, never edited in place. The encoding is part of the tag because
 * an ETag identifies the SELECTED representation: the gzip bytes and the identity bytes of one file
 * are two representations, and a shared cache keyed on one tag would serve the wrong one.
 */
function etagFor(st: Stats, encoding: "gzip" | null): string {
  const tag = `${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}`;
  return encoding === null ? `"${tag}"` : `"${tag}-gzip"`;
}

/** Whether the client's conditional request already holds this representation (→ 304, no body). */
function isNotModified(req: IncomingMessage, etag: string, lastModifiedMs: number): boolean {
  const inm = req.headers["if-none-match"];
  if (inm !== undefined) {
    // if-none-match WINS over if-modified-since when both are present (RFC 9110 §13.1.3).
    const value = Array.isArray(inm) ? inm.join(",") : inm;
    return value
      .split(",")
      .map((c) => c.trim().replace(/^W\//, ""))
      .some((c) => c === "*" || c === etag);
  }
  const ims = req.headers["if-modified-since"];
  if (typeof ims === "string") {
    const since = Date.parse(ims);
    // last-modified is second-granular on the wire, so compare at that granularity or every
    // sub-second remainder reads as "modified" and the 304 never fires.
    return Number.isFinite(since) && Math.floor(lastModifiedMs / 1000) * 1000 <= since;
  }
  return false;
}

/**
 * Resolve `pathname` within `root`, returning the absolute path ONLY if it stays inside root.
 * Returns null on any escape (the path-traversal guard) — caller treats null as a miss (404).
 */
function safeResolve(root: string, pathname: string): string | null {
  const candidate = resolve(root, "." + pathname); // leading "." anchors a rooted path under root
  if (candidate === root || candidate.startsWith(root + sep)) return candidate;
  return null;
}

/** Stream a regular file to the response. Returns false (response untouched) if it isn't a real file. */
async function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  filePath: string,
): Promise<boolean> {
  // A precompressed sibling is a REPRESENTATION, reached only through content negotiation — never a
  // file this function serves. Directly it would be gzip bytes with no `content-encoding` (an
  // unreadable download) and, under /assets/, a year in the cache under a name no page ever names.
  //
  // The check is on the RESOLVED path, which is the only string that says what will actually be
  // opened. Checking the request URL instead leaves the whole family of shapes that resolve to the
  // same file — `…js.gz/`, `…js.gz%2F`, `…js.gz/.` — walking straight past it (reviewer's finding,
  // 2026-08-14: each one served gzip bytes as application/octet-stream, immutable, for a year).
  if (filePath.toLowerCase().endsWith(".gz")) return false;

  let st: Stats;
  try {
    st = await stat(filePath);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;

  // Pick the representation: the precompressed sibling when the client takes gzip and the build made
  // one, identity otherwise. `bodyStat` is the one the length and the validator are derived from.
  const compressible = COMPRESSIBLE_EXTENSIONS.has(extname(filePath).toLowerCase());
  let bodyPath = filePath;
  let bodyStat = st;
  let encoding: "gzip" | null = null;
  if (compressible && acceptsGzip(req.headers["accept-encoding"])) {
    try {
      const gzStat = await stat(filePath + ".gz");
      if (gzStat.isFile()) {
        bodyPath = filePath + ".gz";
        bodyStat = gzStat;
        encoding = "gzip";
      }
    } catch {
      // No sibling (a build without the precompress step, or a type it skips) — identity bytes.
    }
  }

  const etag = etagFor(bodyStat, encoding);
  const cacheControl = cacheControlFor(root, filePath);
  const lastModified = new Date(Math.floor(bodyStat.mtimeMs / 1000) * 1000).toUTCString();

  // 304 carries the caching metadata and NOTHING that describes a body (RFC 9110 §15.4.5). `vary`
  // rides along whenever the response was negotiated, so a shared cache keeps keying on the encoding.
  if (isNotModified(req, etag, bodyStat.mtimeMs)) {
    const notModified: Record<string, string> = {
      "cache-control": cacheControl,
      etag,
      "last-modified": lastModified,
    };
    if (compressible) notModified["vary"] = "accept-encoding";
    res.writeHead(304, notModified);
    res.end();
    return true;
  }

  const headers: Record<string, string> = {
    // ALWAYS the original file's type: `content-encoding` is a transformation of the same
    // representation, so `.js.gz` is still `text/javascript`, never application/gzip.
    "content-type": contentTypeFor(filePath),
    "content-length": String(bodyStat.size),
    "cache-control": cacheControl,
    etag,
    "last-modified": lastModified,
  };
  if (compressible) headers["vary"] = "accept-encoding";
  if (encoding !== null) headers["content-encoding"] = encoding;

  return await new Promise<boolean>((resolveP) => {
    const stream = createReadStream(bodyPath);
    let opened = false;
    stream.on("open", () => {
      opened = true;
      res.writeHead(200, headers);
      stream.pipe(res);
    });
    stream.on("error", () => {
      if (!opened && !res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
      } else {
        res.end();
      }
      resolveP(true); // a response was sent (or attempted) — the caller must not also respond
    });
    res.on("finish", () => resolveP(true));
  });
}

/**
 * Serve a static file from `rootDir` for a GET, with SPA fallback to index.html. Returns true if a
 * response was sent; false if the caller should handle the miss (no matching file, traversal attempt,
 * or no index.html to fall back to). Path-traversal-safe (resolve + in-root prefix check).
 */
export async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  rootDir: string,
): Promise<boolean> {
  const root = resolve(rootDir);

  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
  } catch {
    return false; // malformed percent-encoding — treat as a miss
  }

  // Direct file hit (e.g. /assets/app.js), traversal-guarded. `.gz` siblings are refused inside
  // sendFile, on the resolved path — see the comment there.
  const target = safeResolve(root, pathname);
  if (target === null) return false; // escaped root — caller 404s, no detail leaked
  if (target !== root) {
    if (await sendFile(req, res, root, target)) return true;
  }

  // SPA fallback: serve index.html for an unmatched, extensionless route (/, /connectors, /audit …)
  // so client-side history routing resolves. A missing ASSET (has an extension) 404s instead of
  // returning HTML, so a broken script tag fails loudly rather than silently rendering the shell.
  if (extname(pathname) === "") {
    return await sendFile(req, res, root, join(root, "index.html"));
  }
  return false;
}
