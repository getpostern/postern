// Router seams — DB-free. Covers param extraction, method/path matching (404 vs 405), the
// 1MB-capped JSON body reader, the error->HTTP-status map (no internal leak on 500), and sendJson's
// content encoding (gzip ONLY for a client that advertised it).

import { describe, it, expect } from "vitest";
import { PassThrough } from "node:stream";
import { createServer, request as httpRequest, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import { ZodError, z } from "zod";
import {
  Router,
  readJson,
  sendJson,
  errorToStatus,
  splitPath,
  ValidationError,
  UnauthorizedError,
  PayloadTooLargeError,
  UnsupportedMediaTypeError,
  COMPRESS_MIN_BYTES,
  MAX_BODY_BYTES,
  MAX_INGEST_BODY_BYTES,
} from "./router.js";
import { AccessDenied } from "../auth/index.js";
import { CursorKeyUnavailable, INTERNAL_ERROR_MESSAGE } from "../core/errors.js";
import type { IncomingMessage, ServerResponse } from "node:http";

const noop = () => {};

describe("Router.match", () => {
  const r = new Router()
    .get("/api/agents", noop)
    .post("/api/agents", noop)
    .patch("/api/agents/:agentId", noop)
    .get("/api/records/:sector/:id", noop);

  it("extracts :params", () => {
    const m = r.match("GET", "/api/records/finance.transaction/abc-123");
    expect(m.kind).toBe("match");
    if (m.kind === "match") {
      expect(m.params).toEqual({ sector: "finance.transaction", id: "abc-123" });
    }
  });

  it("single :param", () => {
    const m = r.match("PATCH", "/api/agents/claude");
    expect(m.kind).toBe("match");
    if (m.kind === "match") expect(m.params).toEqual({ agentId: "claude" });
  });

  it("unknown path -> not_found (404)", () => {
    expect(r.match("GET", "/api/nope").kind).toBe("not_found");
  });

  it("known path, wrong method -> method_not_allowed (405)", () => {
    const m = r.match("DELETE", "/api/agents");
    expect(m.kind).toBe("method_not_allowed");
    if (m.kind === "method_not_allowed") {
      expect(m.allow).toContain("GET");
      expect(m.allow).toContain("POST");
    }
  });

  it("trailing slash is normalized", () => {
    expect(r.match("GET", "/api/agents/").kind).toBe("match");
  });
});

describe("splitPath", () => {
  it("drops empty segments", () => {
    expect(splitPath("/api/agents/")).toEqual(["api", "agents"]);
    expect(splitPath("/")).toEqual([]);
  });
});

/**
 * Build a fake IncomingMessage from a body string by streaming it through a PassThrough. It carries
 * the framing headers a real request has; by default the body is declared JSON, as a correct client
 * declares it. Pass `headers` to declare something else (or nothing).
 */
function fakeReq(body: string, headers?: Record<string, string>): IncomingMessage {
  const stream = new PassThrough();
  stream.end(Buffer.from(body, "utf8"));
  const req = stream as unknown as IncomingMessage;
  req.headers = headers ?? {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(body)),
  };
  return req;
}

/** A body of `body` declared with `type` (undefined = no Content-Type header at all). */
function typedReq(body: string, type: string | undefined): IncomingMessage {
  const headers: Record<string, string> = { "content-length": String(Buffer.byteLength(body)) };
  if (type !== undefined) headers["content-type"] = type;
  return fakeReq(body, headers);
}

describe("readJson", () => {
  it("parses a JSON body", async () => {
    const out = await readJson(fakeReq(JSON.stringify({ a: 1, b: "x" })));
    expect(out).toEqual({ a: 1, b: "x" });
  });

  it("empty body -> {}", async () => {
    expect(await readJson(fakeReq(""))).toEqual({});
  });

  it("non-JSON -> ValidationError (400)", async () => {
    await expect(readJson(fakeReq("not json {"))).rejects.toBeInstanceOf(ValidationError);
  });

  it("oversize body -> PayloadTooLargeError (400)", async () => {
    const big = "x".repeat(MAX_BODY_BYTES + 10);
    await expect(readJson(fakeReq(JSON.stringify({ big })))).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
  });

  // ADR 0044 §2: a body is JSON only when the request says so. Each refused shape below is one a page
  // on another site can send WITHOUT a preflight (or, for "no type", with a typeless Blob).
  for (const type of [
    "text/plain;charset=UTF-8",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
    "text/plain; x=application/json", // the substring trap: still text/plain
    undefined, // a typeless Blob arrives with a body and no Content-Type
  ]) {
    it(`a JSON body declared ${type ?? "with no type"} is refused (415) before a byte is read`, async () => {
      const req = typedReq(JSON.stringify({ a: 1 }), type);
      await expect(readJson(req)).rejects.toBeInstanceOf(UnsupportedMediaTypeError);
      // Nothing consumed: no reader attached, and every byte is still sitting in the stream.
      expect((req as unknown as PassThrough).listenerCount("data")).toBe(0);
      expect((req as unknown as PassThrough).readableLength).toBe(Buffer.byteLength(JSON.stringify({ a: 1 })));
    });
  }

  it("a chunked body (no Content-Length) declared text/plain is refused too", async () => {
    const req = fakeReq('{"a":1}', { "transfer-encoding": "chunked", "content-type": "text/plain" });
    await expect(readJson(req)).rejects.toBeInstanceOf(UnsupportedMediaTypeError);
  });

  for (const type of ["application/json", "application/json; charset=utf-8", "Application/JSON"]) {
    it(`a body declared ${type} is parsed`, async () => {
      expect(await readJson(typedReq('{"a":1}', type))).toEqual({ a: 1 });
    });
  }

  it("no body at all needs no type: the Console's bodyless POST still reads as {}", async () => {
    expect(await readJson(fakeReq("", { "content-length": "0" }))).toEqual({});
    expect(await readJson(fakeReq("", {}))).toEqual({});
    expect(await readJson(fakeReq("", { "content-length": "0", "content-type": "text/plain" }))).toEqual({});
  });

  it("anyDeclaredType keeps today's parsing (the bearer mirror and push ingest only)", async () => {
    expect(await readJson(typedReq('{"a":1}', "text/plain"), undefined, { anyDeclaredType: true })).toEqual({ a: 1 });
    expect(await readJson(typedReq('{"a":1}', undefined), undefined, { anyDeclaredType: true })).toEqual({ a: 1 });
  });

  it("a >1MB body is rejected by default but accepted under the larger ingest cap (#28)", async () => {
    const payload = JSON.stringify({ big: "x".repeat(MAX_BODY_BYTES + 50_000) }); // ~1.05 MB, over the default 1 MB
    // default cap -> rejected
    await expect(readJson(fakeReq(payload))).rejects.toBeInstanceOf(PayloadTooLargeError);
    // larger ingest cap -> parsed in full (still bounded well under 25 MB)
    const out = (await readJson(fakeReq(payload), MAX_INGEST_BODY_BYTES)) as { big: string };
    expect(out.big.length).toBe(MAX_BODY_BYTES + 50_000);
  });
});

describe("errorToStatus", () => {
  it("ValidationError -> 400", () => {
    expect(errorToStatus(new ValidationError("bad")).status).toBe(400);
  });
  it("ZodError -> 400", () => {
    const ze = z.object({ x: z.string() }).safeParse({ x: 1 });
    expect(ze.success).toBe(false);
    if (!ze.success) expect(errorToStatus(ze.error as ZodError).status).toBe(400);
  });
  it("PayloadTooLargeError -> 400", () => {
    expect(errorToStatus(new PayloadTooLargeError("big")).status).toBe(400);
  });
  it("UnsupportedMediaTypeError -> 415 naming the type to send", () => {
    const { status, body } = errorToStatus(new UnsupportedMediaTypeError("x"));
    expect(status).toBe(415);
    expect(body.error).toMatch(/Content-Type: application\/json/);
  });
  it("UnauthorizedError -> 401", () => {
    expect(errorToStatus(new UnauthorizedError("no bearer")).status).toBe(401);
  });
  it("AccessDenied -> 403", () => {
    expect(errorToStatus(new AccessDenied("finance")).status).toBe(403);
  });
  it("unexpected error -> 500 with NO internal detail leaked", () => {
    const out = errorToStatus(new Error("secret-token-abc123 stack detail"));
    expect(out.status).toBe(500);
    // The one fixed sentence every edge answers (src/core/errors.ts; it was the bare "internal error").
    expect(out.body.error).toBe(INTERNAL_ERROR_MESSAGE);
    expect(JSON.stringify(out.body)).not.toContain("secret-token-abc123");
  });
  // small-debts item 3: the caller's errors pass with their text, the closed list read from one place.
  it("CursorKeyUnavailable -> 503 with its own fixed sentence (it was a 500)", () => {
    const out = errorToStatus(new CursorKeyUnavailable());
    expect(out.status).toBe(503);
    expect(out.body.error).toBe(new CursorKeyUnavailable().message);
  });
});

// ── sendJson content encoding ─────────────────────────────────────────────────────────────────
// The binding rule: gzip ONLY for a client that advertised it. A client that did not gets exactly
// the bytes it got before compression existed. Everything below reads the RAW socket bytes through
// node:http rather than fetch, because fetch decompresses transparently — it would hand back a
// decoded body and hide the very thing under test.

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/** Serve ONE request from a real http server with the given handler; return the raw wire bytes. */
async function roundTrip(
  handler: (res: ServerResponse) => void,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<RawResponse> {
  const server: Server = createServer((_req, res) => handler(res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  try {
    return await new Promise<RawResponse>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/", method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end();
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** A body comfortably over the threshold, shaped like a mirror row page (the case that pays). */
const BIG = {
  sector: "finance.transaction",
  count: 200,
  has_more: true,
  rows: Array.from({ length: 200 }, (_, i) => ({
    id: `row-${i}`,
    source_object_id: `plaid_txn_${i}_QJ8xKd9Mn2LpVw`,
    posted_at: "2026-08-01T00:00:00.000Z",
    amount: `-${(i % 97) + 1}.42`,
    currency: "USD",
    merchant: "Blue Bottle Coffee",
    description: `SQ *BLUE BOTTLE COFFEE OAKLAND CA ${i}`,
  })),
};
const BIG_JSON = JSON.stringify(BIG);

describe("sendJson: gzip only for a client that advertised it", () => {
  it("the fixture is over the threshold (otherwise every case below is vacuous)", () => {
    expect(Buffer.byteLength(BIG_JSON)).toBeGreaterThan(COMPRESS_MIN_BYTES);
  });

  it("Accept-Encoding: gzip + an over-threshold body → gzip, Vary, an honest content-length, decodes byte-identical", async () => {
    const res = await roundTrip((r) => sendJson(r, 200, BIG), { "accept-encoding": "gzip" });

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.headers["vary"]).toBe("Accept-Encoding");
    expect(res.headers["content-type"]).toBe("application/json");
    // The declared length is the length of what was actually written — never the decoded length.
    expect(res.headers["content-length"]).toBe(String(res.body.length));
    expect(res.body.length).toBeLessThan(Buffer.byteLength(BIG_JSON));
    // Decompresses to the exact bytes the identity path would have sent.
    expect(gunzipSync(res.body).toString("utf8")).toBe(BIG_JSON);
  });

  it("no Accept-Encoding → identity: same status, same headers, byte-identical payload", async () => {
    const res = await roundTrip((r) => sendJson(r, 200, BIG));

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers["vary"]).toBeUndefined();
    expect(res.headers["content-type"]).toBe("application/json");
    expect(res.body.toString("utf8")).toBe(BIG_JSON);
    // Unchanged framing: this path never declared a length — Node chunks it, exactly as before.
    // The invariant that matters is that a length, when present, describes the bytes actually sent.
    expect(res.headers["content-length"]).toBeUndefined();
    expect(res.headers["transfer-encoding"]).toBe("chunked");
  });

  // THE falsifier. A client that never named gzip must never receive encoded bytes — no matter what
  // else it put in the header. `*` is in this list on purpose: a wildcard is not an ask.
  const NEVER_GZIP = [
    "identity",
    "deflate",
    "br",
    "br, deflate",
    "*",
    "*;q=1.0",
    "gzip;q=0",
    "gzip;q=0.0",
    "GZIP;q=0",
    "deflate, gzip;q=0",
    // Optional whitespace around the parameter `=` is legal (RFC 9110 §5.6.6). These are refusals
    // spelled with OWS: a parser that only matches the tight form misses them and fails OPEN, which
    // is the one direction the gate must never fail in.
    "gzip ; q = 0",
    "gzip;q = 0",
    "gzip ;q=0",
    "deflate, gzip ; q = 0",
    "",
  ];
  for (const header of NEVER_GZIP) {
    it(`Accept-Encoding: ${JSON.stringify(header)} → identity, never encoded`, async () => {
      const res = await roundTrip((r) => sendJson(r, 200, BIG), { "accept-encoding": header });
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(res.headers["vary"]).toBeUndefined();
      expect(res.body.toString("utf8")).toBe(BIG_JSON);
    });
  }

  const DOES_GZIP = [
    "gzip",
    "GZIP",
    "gzip;q=1.0",
    "deflate, gzip;q=0.8",
    "br;q=1.0, gzip;q=0.5",
    "x-gzip",
    // The OWS spelling of an ACCEPTANCE — the same parser change must not turn these into refusals.
    "gzip ; q = 0.5",
    " gzip ",
  ];
  for (const header of DOES_GZIP) {
    it(`Accept-Encoding: ${JSON.stringify(header)} → gzip`, async () => {
      const res = await roundTrip((r) => sendJson(r, 200, BIG), { "accept-encoding": header });
      expect(res.headers["content-encoding"]).toBe("gzip");
      expect(gunzipSync(res.body).toString("utf8")).toBe(BIG_JSON);
    });
  }

  it("under the threshold → identity even when gzip is advertised (and the boundary is exact)", async () => {
    // A body whose JSON is one byte SHORT of the threshold, and one that exactly reaches it.
    const pad = (n: number) => JSON.stringify({ v: "x".repeat(n) });
    const overhead = Buffer.byteLength(pad(0));
    const just_under = { v: "x".repeat(COMPRESS_MIN_BYTES - overhead - 1) };
    const exactly_at = { v: "x".repeat(COMPRESS_MIN_BYTES - overhead) };
    expect(Buffer.byteLength(JSON.stringify(just_under))).toBe(COMPRESS_MIN_BYTES - 1);
    expect(Buffer.byteLength(JSON.stringify(exactly_at))).toBe(COMPRESS_MIN_BYTES);

    const under = await roundTrip((r) => sendJson(r, 200, just_under), { "accept-encoding": "gzip" });
    expect(under.headers["content-encoding"]).toBeUndefined();
    expect(under.body.toString("utf8")).toBe(JSON.stringify(just_under));

    const at = await roundTrip((r) => sendJson(r, 200, exactly_at), { "accept-encoding": "gzip" });
    expect(at.headers["content-encoding"]).toBe("gzip");
  });

  // Error responses are NOT a special case, and it would be wrong to claim they are exempt: they run
  // the same opt-in negotiation as any other response. A small one stays identity because it is small
  // (not because it is an error), and a large one compresses for a client that advertised gzip. What
  // holds for every error, at every size, is the property the two cells below share: the status is
  // preserved, and a client that did not advertise gets the identity bytes.
  it("a small error stays identity for an advertising client — it is under the threshold, not exempt", async () => {
    const { status, body } = errorToStatus(new Error("secret-token-abc123 stack detail"));
    const encoded = JSON.stringify(body);
    expect(Buffer.byteLength(encoded)).toBeLessThan(COMPRESS_MIN_BYTES);

    const res = await roundTrip((r) => sendJson(r, status, body), { "accept-encoding": "gzip" });
    expect(res.status).toBe(500);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body.toString("utf8")).toBe(encoded);
  });

  it("a LARGE validation error gzips when advertised and stays identity when not — same negotiation, status intact", async () => {
    // errorToStatus flattens every ZodError issue into the message, so a body validated against an
    // array schema produces a 400 far over the threshold. Pinning it as intended behaviour, not an
    // accident: nothing about an error status exempts a response from the encoding it negotiated.
    const parsed = z
      .array(z.object({ id: z.string() }))
      .safeParse(Array.from({ length: 120 }, () => ({ id: 1 })));
    expect(parsed.success).toBe(false);
    const { status, body } = errorToStatus((parsed as { error: ZodError }).error);
    const encoded = JSON.stringify(body);
    expect(status).toBe(400);
    expect(Buffer.byteLength(encoded)).toBeGreaterThan(COMPRESS_MIN_BYTES);

    const advertised = await roundTrip((r) => sendJson(r, status, body), {
      "accept-encoding": "gzip",
    });
    expect(advertised.status).toBe(400);
    expect(advertised.headers["content-encoding"]).toBe("gzip");
    // The 400 still NAMES the offending fields once decoded — compression changes bytes, not content.
    expect(gunzipSync(advertised.body).toString("utf8")).toBe(encoded);
    expect(JSON.parse(gunzipSync(advertised.body).toString("utf8")).error).toContain("validation failed");

    const plain = await roundTrip((r) => sendJson(r, status, body));
    expect(plain.status).toBe(400);
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.body.toString("utf8")).toBe(encoded);
  });

  it("HEAD is never encoded (Node drops the body; an encoded content-length would describe bytes that never leave)", async () => {
    const res = await roundTrip((r) => sendJson(r, 200, BIG), { "accept-encoding": "gzip" }, "HEAD");
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body.length).toBe(0);
  });

  it("a response with no attached request (a hand-built test double) falls back to identity", () => {
    // The shape several suites in this repo use to capture a response. No `req` → no way to know what
    // the client accepts → identity. Failing toward today's behaviour is the only safe direction.
    let written = "";
    let status = 0;
    let headers: Record<string, string> = {};
    const fake = {
      writeHead(s: number, h: Record<string, string>) {
        status = s;
        headers = h;
        return this;
      },
      end(payload?: string) {
        if (payload) written += payload;
      },
    } as unknown as ServerResponse;

    sendJson(fake, 200, BIG);
    expect(status).toBe(200);
    expect(headers).toEqual({ "content-type": "application/json" });
    expect(written).toBe(BIG_JSON);
  });
});
