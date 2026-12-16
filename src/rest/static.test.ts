// serveStatic over real HTTP against a temp build dir: serves an asset, SPA-falls-back to index.html
// for an extensionless route, 404s a missing asset, and rejects path traversal (never serving a file
// outside the root). Plus the createRestApp integration: /api/* misses stay JSON 404 while a non-/api
// GET miss serves the Console. DB-free (no /healthz hit here).
//
// DELIVERY (perf wave 2026-08, console-3 + console-2). The temp root below is built to MIRROR a real
// `vite build`: content-hashed files under assets/, vendored woff2 under fonts/, an unhashed file at
// the root, and a `.gz` sibling beside each compressible asset written with the same node:zlib the
// build's precompress plugin uses. The cells then pin the three properties that decide what a browser
// re-downloads: the freshness lifetime, the validator, and the negotiated encoding. Written against
// the WIRE (real sockets, real headers) rather than the function's internals, because every one of
// them is a header a cache reads and nothing else observes.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, request as httpRequest, type Server, type OutgoingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { serveStatic } from "./static.js";
import { createRestApp } from "./index.js";

const INDEX_HTML = "<!doctype html><html><body><div id=app>SPA SHELL</div></body></html>";
const APP_JS = "console.log('pci console app');";
const SECRET = "TOP SECRET — must never be served";
// Big enough that gzip is a real saving, and repetitive so the saving is unmistakable — a hashed
// bundle is what this whole path exists for.
const BUNDLE_JS = `${"const answer=42;// pci console bundle\n".repeat(400)}export{};\n`;
const STYLES_CSS = ".ink{color:#1a1a1a}\n".repeat(200);
// Not real woff2 — nothing parses it here. What matters is the EXTENSION and that a `.gz` sibling
// exists beside it: the guard is that an already-compressed type is never negotiated even so.
const FONT_BYTES = Buffer.from("wOF2 not-a-real-font ".repeat(200), "utf8");
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg">${"<rect/>".repeat(200)}</svg>`;
const LICENCE_TXT = `Copyright (c) the authors.\n${"Permission is hereby granted. ".repeat(60)}\n`;

const IMMUTABLE = "public, max-age=31536000, immutable";

let baseDir: string;
let root: string;

// Server 1: serveStatic directly (404 on a miss) — exercises the static handler in isolation.
let staticServer: Server;
let staticPort: number;
// Server 2: the full REST app pointed at the temp root — exercises the handle() integration.
let appServer: Server;
let appPort: number;

/** Write a file AND the precompressed sibling the build would lay beside it. */
async function writeWithGz(path: string, body: string | Buffer): Promise<void> {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  await writeFile(path, buf);
  await writeFile(path + ".gz", gzipSync(buf, { level: 9 }));
}

beforeAll(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "pci-static-"));
  root = join(baseDir, "dist");
  await mkdir(join(root, "assets"), { recursive: true });
  await mkdir(join(root, "fonts"), { recursive: true });
  await writeWithGz(join(root, "index.html"), INDEX_HTML);
  await writeFile(join(root, "assets", "app.js"), APP_JS); // no sibling: the identity-only case
  await writeWithGz(join(root, "assets", "index-D34DB33F.js"), BUNDLE_JS);
  await writeWithGz(join(root, "assets", "index-C0FFEE01.css"), STYLES_CSS);
  await writeWithGz(join(root, "fonts", "eb-garamond-var.woff2"), FONT_BYTES);
  // `fonts/` is not only binaries: the vendored faces ship with their licences and a README, under
  // stable names, and those are ordinary editable text.
  await writeWithGz(join(root, "fonts", "OFL-EB-Garamond.txt"), LICENCE_TXT);
  await writeFile(join(root, "fonts", "README.md"), "# vendored faces\n");
  await writeWithGz(join(root, "postern-door.svg"), FAVICON_SVG);
  // A file OUTSIDE the served root — a traversal escape would expose it.
  await writeFile(join(baseDir, "secret.txt"), SECRET);

  staticServer = createServer((req, res) => {
    void (async () => {
      const served = await serveStatic(req, res, root);
      if (!served) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
    })();
  });
  await new Promise<void>((resolve) => staticServer.listen(0, "127.0.0.1", resolve));
  staticPort = (staticServer.address() as AddressInfo).port;

  appServer = createServer(createRestApp({ staticDir: root }));
  await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", resolve));
  appPort = (appServer.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => staticServer.close(() => resolve()));
  await new Promise<void>((resolve) => appServer.close(() => resolve()));
  await rm(baseDir, { recursive: true, force: true });
});

type Res = {
  status: number;
  body: string;
  /** The RAW bytes off the socket — undecoded, so a gzip body stays gzip. */
  bytes: Buffer;
  contentType: string | undefined;
  headers: Record<string, string | string[] | undefined>;
};

/**
 * Raw request with FULL path control (so encoded-traversal paths reach the server verbatim) and full
 * header control. Node's http client sends NO accept-encoding of its own and never auto-decompresses,
 * which is exactly what these cells need: the encoding under test is the one we asked for.
 */
function raw(
  port: number,
  opts: { method?: string; path: string; headers?: OutgoingHttpHeaders },
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path, headers: opts.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            body: bytes.toString("utf8"),
            bytes,
            contentType: res.headers["content-type"],
            headers: res.headers,
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const GZIP = { "accept-encoding": "gzip, deflate, br" };

describe("serveStatic", () => {
  it("serves a built asset with the right content-type", async () => {
    const res = await raw(staticPort, { path: "/assets/app.js" });
    expect(res.status).toBe(200);
    expect(res.body).toBe(APP_JS);
    expect(res.contentType).toMatch(/javascript/);
  });

  it("serves index.html at /", async () => {
    const res = await raw(staticPort, { path: "/" });
    expect(res.status).toBe(200);
    expect(res.body).toBe(INDEX_HTML);
    expect(res.contentType).toMatch(/html/);
  });

  it("SPA-falls-back to index.html for an unknown extensionless route", async () => {
    const res = await raw(staticPort, { path: "/connectors/new" });
    expect(res.status).toBe(200);
    expect(res.body).toBe(INDEX_HTML);
  });

  it("404s a missing asset (an extension does NOT fall back to HTML)", async () => {
    const res = await raw(staticPort, { path: "/assets/missing.js" });
    expect(res.status).toBe(404);
    expect(res.body).not.toBe(INDEX_HTML);
  });

  it("rejects path traversal (encoded ../) and never serves a file outside root", async () => {
    const res = await raw(staticPort, { path: "/%2e%2e/secret.txt" });
    expect(res.status).toBe(404);
    expect(res.body).not.toContain("TOP SECRET");
  });

  it("rejects deep encoded traversal", async () => {
    const res = await raw(staticPort, { path: "/assets/%2e%2e/%2e%2e/secret.txt" });
    expect(res.status).toBe(404);
    expect(res.body).not.toContain("TOP SECRET");
  });

  it("rejects the traversal shapes that survive URL parsing (encoded SEPARATOR)", async () => {
    // The two cells above cannot fail: WHATWG URL resolves `%2e%2e` to `..` and normalizes the
    // segment away BEFORE any of our code runs, so they 404 with the in-root check deleted (proved by
    // mutation, 2026-08-14). The escape that reaches us is an encoded SLASH — `%2f` is NOT a path
    // separator to the URL parser, so the segment survives parsing intact and only becomes `../`
    // when we percent-decode it. That is the input the in-root check exists for.
    for (const path of ["/..%2fsecret.txt", "/assets/..%2f..%2fsecret.txt", "/%2e%2e%2fsecret.txt"]) {
      const res = await raw(staticPort, { path });
      expect(res.status, path).toBe(404);
      expect(res.body, path).not.toContain("TOP SECRET");
    }
    // Anti-vacuity: the file really is there to be stolen, one directory up from the served root.
    expect(readFileSync(join(baseDir, "secret.txt"), "utf8")).toContain("TOP SECRET");
  });
});

describe("serveStatic cache lifetime (console-3)", () => {
  it("a content-hashed asset is immutable for a year", async () => {
    const res = await raw(staticPort, { path: "/assets/index-D34DB33F.js" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe(IMMUTABLE);
    // Both validators, so a client that ignores the lifetime still revalidates instead of re-downloading.
    expect(res.headers["etag"]).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
    expect(res.headers["last-modified"]).toBeDefined();
  });

  it("a vendored font is immutable for a year — the bytes that never change", async () => {
    const res = await raw(staticPort, { path: "/fonts/eb-garamond-var.woff2" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe(IMMUTABLE);
  });

  it("index.html is never long-cached — asked for by name, at /, or through the SPA fallback", async () => {
    // The correctness cell, not a perf one: the shell is what names the hashed assets, so a cached
    // shell pins a deploy to the old build until the user hard-refreshes. Every path that can produce
    // index.html has to agree, and the SPA fallback is the one that gets missed — it is reached with
    // an arbitrary pathname, so a policy read off the URL instead of the served FILE would long-cache
    // the shell under every route the Console has.
    for (const path of ["/", "/index.html", "/connectors/new", "/sectors/finance/inspect"]) {
      const res = await raw(staticPort, { path });
      expect(res.status, path).toBe(200);
      expect(res.body, path).toBe(INDEX_HTML);
      expect(res.headers["cache-control"], path).toBe("no-cache");
    }
  });

  it("the SPA fallback is the shell wherever it is reached from — including under /assets and /fonts", async () => {
    // The lifetime is read off the FILE, not the URL. Without a probe under the two immutable
    // prefixes, a policy keyed on the request path would look correct everywhere it was tested and
    // still hand out a year-long copy of the SHELL to anyone who mistyped an asset URL (reviewer's
    // finding, 2026-08-14: no cell sat under those prefixes).
    for (const path of ["/assets/no-such-page", "/fonts/no-such-page", "/deep/route/somewhere"]) {
      const res = await raw(staticPort, { path });
      expect(res.status, path).toBe(200);
      expect(res.body, path).toBe(INDEX_HTML);
      expect(res.headers["cache-control"], path).toBe("no-cache");
    }
  });

  it("a licence text in fonts/ is not frozen for a year — only the binaries are", async () => {
    // `fonts/` ships README.md and the OFL texts beside the woff2. Their names are stable while their
    // CONTENT is editable, which is the exact opposite of the immutable contract: a corrected licence
    // could never reach a browser that had loaded the Console once (reviewer's finding, 2026-08-14).
    for (const path of ["/fonts/OFL-EB-Garamond.txt", "/fonts/README.md"]) {
      const res = await raw(staticPort, { path });
      expect(res.status, path).toBe(200);
      expect(res.headers["cache-control"], path).toBe("no-cache");
    }
    // …while the face beside them keeps the year, or this cell would "pass" by breaking the win.
    const font = await raw(staticPort, { path: "/fonts/eb-garamond-var.woff2" });
    expect(font.headers["cache-control"]).toBe(IMMUTABLE);
  });

  it("an unhashed root asset revalidates rather than sticking for a year", async () => {
    // /postern-door.svg keeps its name across deploys, so its CONTENT is what changes — immutable
    // there would freeze a replaced favicon in every browser that ever loaded the Console.
    const res = await raw(staticPort, { path: "/postern-door.svg" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  it("a matching if-none-match gets a bodyless 304 with the caching metadata", async () => {
    const first = await raw(staticPort, { path: "/assets/index-D34DB33F.js" });
    const etag = first.headers["etag"] as string;
    const second = await raw(staticPort, {
      path: "/assets/index-D34DB33F.js",
      headers: { "if-none-match": etag },
    });
    expect(second.status).toBe(304);
    expect(second.bytes.byteLength).toBe(0);
    expect(second.headers["etag"]).toBe(etag);
    expect(second.headers["cache-control"]).toBe(IMMUTABLE);
    // A 304 that described a body would be a protocol error and can hang a client.
    expect(second.headers["content-length"]).toBeUndefined();
    // `vary` has to ride the 304 too: a shared cache updates its stored entry from these headers, and
    // an entry that loses its vary key starts answering gzip requests with the identity copy.
    expect(second.headers["vary"]).toBe("accept-encoding");
  });

  it("a stale if-none-match still gets the file", async () => {
    // Anti-vacuity for the cell above: if the handler answered 304 to any conditional request, the
    // Console would break on every deploy and that cell would still be green.
    const res = await raw(staticPort, {
      path: "/assets/index-D34DB33F.js",
      headers: { "if-none-match": '"deadbeef-deadbeef"' },
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe(BUNDLE_JS);
  });

  it("if-modified-since revalidates the no-cache shell for free", async () => {
    const first = await raw(staticPort, { path: "/" });
    const res = await raw(staticPort, {
      path: "/",
      headers: { "if-modified-since": first.headers["last-modified"] as string },
    });
    expect(res.status).toBe(304);
    expect(res.bytes.byteLength).toBe(0);
    // …and a client that has never seen the file gets it, so the 304 is about the validator.
    const old = await raw(staticPort, {
      path: "/",
      headers: { "if-modified-since": new Date(0).toUTCString() },
    });
    expect(old.status).toBe(200);
    expect(old.body).toBe(INDEX_HTML);
  });
});

describe("serveStatic content negotiation (console-2)", () => {
  it("gzip is served when the client advertises it, and decompresses byte-identical", async () => {
    const res = await raw(staticPort, { path: "/assets/index-D34DB33F.js", headers: GZIP });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.headers["vary"]).toBe("accept-encoding");
    // The content-type stays the ORIGINAL type: gzip is an encoding of that representation, not a
    // different one. Get this wrong and the browser downloads the bundle instead of executing it.
    expect(res.contentType).toMatch(/javascript/);
    expect(gunzipSync(res.bytes).toString("utf8")).toBe(BUNDLE_JS);
    // Exact length, not chunked — the whole reason the build precompresses instead of the edge gzipping.
    expect(res.headers["content-length"]).toBe(String(res.bytes.byteLength));
    // …and it is actually a saving worth the code.
    expect(res.bytes.byteLength).toBeLessThan(Buffer.byteLength(BUNDLE_JS) / 3);
  });

  it("a client that does not advertise gzip gets identity bytes", async () => {
    const res = await raw(staticPort, { path: "/assets/index-D34DB33F.js" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body).toBe(BUNDLE_JS);
    // `vary` regardless: the response is negotiated whichever way it came out, and a shared cache that
    // stored this identity copy without it would hand it to a client that asked for gzip (and worse).
    expect(res.headers["vary"]).toBe("accept-encoding");
  });

  it("gzip;q=0 is a refusal, not an offer", async () => {
    const res = await raw(staticPort, {
      path: "/assets/index-D34DB33F.js",
      headers: { "accept-encoding": "gzip;q=0, identity" },
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body).toBe(BUNDLE_JS);
    // …while a bare wildcard IS an offer.
    const star = await raw(staticPort, {
      path: "/assets/index-D34DB33F.js",
      headers: { "accept-encoding": "*" },
    });
    expect(star.headers["content-encoding"]).toBe("gzip");
  });

  it("CSS negotiates too", async () => {
    const res = await raw(staticPort, { path: "/assets/index-C0FFEE01.css", headers: GZIP });
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.contentType).toMatch(/css/);
    expect(gunzipSync(res.bytes).toString("utf8")).toBe(STYLES_CSS);
  });

  it("SVG negotiates too — it is text, unlike the other image types", async () => {
    const res = await raw(staticPort, { path: "/postern-door.svg", headers: GZIP });
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(res.bytes).toString("utf8")).toBe(FAVICON_SVG);
  });

  it("an already-compressed type is never negotiated — even with a sibling sitting right there", async () => {
    // The fixture deliberately carries a woff2.gz. Re-compressing a woff2 spends CPU and bytes to
    // make the file BIGGER, and a `vary` on it splits the cache for nothing.
    const res = await raw(staticPort, { path: "/fonts/eb-garamond-var.woff2", headers: GZIP });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers["vary"]).toBeUndefined();
    expect(res.bytes.equals(FONT_BYTES)).toBe(true);
  });

  it("no sibling means identity bytes, not an error", async () => {
    // A dist built before the precompress step (or a type it skips as too small) must still serve.
    const res = await raw(staticPort, { path: "/assets/app.js", headers: GZIP });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body).toBe(APP_JS);
    expect(res.headers["vary"]).toBe("accept-encoding");
  });

  it("the two encodings are two representations — different etags, no cross-serving", async () => {
    // The cache-poisoning shape: one etag for both encodings lets a shared cache answer a gzip
    // request with the identity copy it stored (or hand gzip bytes to a client that refused them).
    const identity = await raw(staticPort, { path: "/assets/index-D34DB33F.js" });
    const gzip = await raw(staticPort, { path: "/assets/index-D34DB33F.js", headers: GZIP });
    expect(gzip.headers["etag"]).not.toBe(identity.headers["etag"]);
    // The encoding MARKER, not just an inequality: the two tags are derived from two files, so they
    // also differ by accident of size and mtime — and an accident is not a guarantee. Drop the marker
    // and the distinctness rests on two files never sharing a size in the same build second.
    expect(gzip.headers["etag"]).toMatch(/-gzip"$/);
    expect(identity.headers["etag"]).not.toMatch(/-gzip"$/);
    // …and each only 304s against its OWN validator.
    const crossed = await raw(staticPort, {
      path: "/assets/index-D34DB33F.js",
      headers: { ...GZIP, "if-none-match": identity.headers["etag"] as string },
    });
    expect(crossed.status).toBe(200);
    expect(crossed.headers["content-encoding"]).toBe("gzip");
    const own = await raw(staticPort, {
      path: "/assets/index-D34DB33F.js",
      headers: { ...GZIP, "if-none-match": gzip.headers["etag"] as string },
    });
    expect(own.status).toBe(304);
  });

  it("a precompressed sibling has no URL of its own — in ANY shape that resolves to it", async () => {
    // Reached directly it would be gzip bytes with no content-encoding — an unreadable file, cached
    // for a year under a name the build never emits into any page. Negotiation is the only door.
    //
    // The tidy `…js.gz` was not enough. A guard on the REQUEST STRING left every shape that resolves
    // to the same file walking past it — trailing slash, encoded slash, trailing `/.` — each of which
    // the reviewer served as application/octet-stream, immutable, for a year (2026-08-14). So the
    // list is the shapes, and the assertion is about the BYTES, not the status: whatever comes back,
    // it must not be the gzip stream.
    for (const path of [
      "/assets/index-D34DB33F.js.gz",
      "/assets/index-D34DB33F.js.gz/",
      "/assets/index-D34DB33F.js.gz%2F",
      "/assets/index-D34DB33F.js.gz/.",
      "/assets/./index-D34DB33F.js.gz",
      "/fonts/../assets/index-D34DB33F.js.gz",
      "/index.html.gz",
    ]) {
      const res = await raw(staticPort, { path, headers: GZIP });
      expect(res.headers["content-encoding"], path).toBeUndefined();
      // The gzip magic number: the one thing that proves the sibling itself came back.
      expect(res.bytes.subarray(0, 2).toString("hex"), path).not.toBe("1f8b");
      // Some of these are extensionless once resolved and legitimately reach the SPA fallback; the
      // rest are misses. Either is fine — what is forbidden is the file.
      if (res.status === 200) expect(res.body, path).toBe(INDEX_HTML);
      else expect(res.status, path).toBe(404);
    }
    // Anti-vacuity: the sibling exists and IS reachable, through negotiation, at the real URL.
    const negotiated = await raw(staticPort, { path: "/assets/index-D34DB33F.js", headers: GZIP });
    expect(negotiated.headers["content-encoding"]).toBe("gzip");
    expect(negotiated.bytes.subarray(0, 2).toString("hex")).toBe("1f8b");
  });
});

describe("the edge and the build agree on what gets precompressed", () => {
  // Two lists, two packages, one meaning: the build (apps/web/vite.config.ts) decides which files get
  // a `.gz` sibling, the edge (static.ts) decides which files it will look for one beside. They can
  // only drift silently — a type the build compresses and the edge ignores is dead weight in the
  // image; a type the edge negotiates and the build skips just serves identity bytes forever, i.e.
  // this whole unit quietly not working for that type. Read as TEXT because neither is exported, and
  // exporting a constant only so a test can see it is how the constant stops meaning anything.
  function extensionSet(source: string, name: string): string[] {
    const m = new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`).exec(source);
    expect(m, `${name} not found — renamed or reshaped`).not.toBeNull();
    return [...m![1].matchAll(/"(\.[a-z0-9]+)"/g)].map((x) => x[1]).sort();
  }

  it("the extension sets are the same set", () => {
    const edge = extensionSet(
      readFileSync(new URL("./static.ts", import.meta.url), "utf8"),
      "COMPRESSIBLE_EXTENSIONS",
    );
    const build = extensionSet(
      readFileSync(new URL("../../apps/web/vite.config.ts", import.meta.url), "utf8"),
      "PRECOMPRESS_EXTENSIONS",
    );
    // Anti-vacuity: two empty lists are trivially equal, and the regex above returns [] on a miss.
    expect(edge.length).toBeGreaterThan(4);
    expect(edge).toContain(".js");
    expect(edge).toContain(".css");
    expect(edge).not.toContain(".woff2"); // already compressed — negotiating it costs bytes
    expect(build).toEqual(edge);
  });
});

describe("createRestApp static integration", () => {
  it("a non-/api GET miss serves the Console (index.html)", async () => {
    const res = await raw(appPort, { path: "/audit" });
    expect(res.status).toBe(200);
    expect(res.body).toBe(INDEX_HTML);
  });

  it("serves a built asset through the app", async () => {
    const res = await raw(appPort, { path: "/assets/app.js" });
    expect(res.status).toBe(200);
    expect(res.body).toBe(APP_JS);
  });

  it("the delivery headers survive the app's own routing", async () => {
    // serveStatic is reached from handle()'s not_found branch; a header set in the handler but
    // stripped or overwritten upstream would be invisible to every cell above.
    const asset = await raw(appPort, { path: "/assets/index-D34DB33F.js", headers: GZIP });
    expect(asset.headers["cache-control"]).toBe(IMMUTABLE);
    expect(asset.headers["content-encoding"]).toBe("gzip");
    const shell = await raw(appPort, { path: "/audit" });
    expect(shell.headers["cache-control"]).toBe("no-cache");
  });

  it("an /api/* miss stays JSON 404 (never the SPA shell)", async () => {
    const res = await raw(appPort, { path: "/api/does-not-exist" });
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not found" });
  });

  it("a non-GET miss is JSON 404 (only GET serves static)", async () => {
    const res = await raw(appPort, { method: "DELETE", path: "/some-page" });
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not found" });
  });
});
