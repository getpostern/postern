// What a failed sync records (small-debts item 3, review B3) — DB-free. A connector's own sentence about
// its source is kept; anything else a sync can throw is recorded as the one fixed sentence, with the detail
// in the log. The real connector messages are imported from their throw sites. All values are invented.

import { describe, it, expect, beforeEach } from "vitest";
import { isSourceSentence, recordedMessage } from "./recorded.js";
import { RetryableError } from "./errors.js";
import { INTERNAL_ERROR_MESSAGE } from "../core/errors.js";
import { AUTH_REFUSED_MESSAGE } from "../connectors/gmail.js";
import { DavRefusedError, googleRefusalMessage } from "../connectors/dav-core.js";
import { TokenEndpointError } from "../oauth/exchange.js";
import { ConfigError } from "../oauth/providers.js";
import { SecretAuthError } from "../secrets/index.js";
import { PROVIDER_RETRYABILITY } from "./retryability.js";

const DRIVER = "connect ECONNREFUSED db-7.internal.invalid:6543 (postgres://pci:invented-pass@db-7.internal.invalid/pci)";

const logged: string[] = [];
beforeEach(() => {
  logged.length = 0;
  const real = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    const text = String(chunk);
    if (text.startsWith("[pci-gateway] internal error")) {
      logged.push(text);
      return true;
    }
    return (real as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  return () => {
    process.stderr.write = real;
  };
});

describe("recordedMessage: the closed list of a sentence for the person", () => {
  // Mutation: isSourceSentence returns true for every Error → the driver's text is recorded and served.
  it("keeps what a connector or the token endpoint wrote about the source", () => {
    for (const [provider, err] of [
      ["gmail", new Error(AUTH_REFUSED_MESSAGE)],
      ["gmail", new Error("gmail: sync failed")],
      ["gmail", new DavRefusedError(googleRefusalMessage("caldav"))],
      ["apple", new Error("apple: DAV connect failed")],
      ["apple", new Error("icloud-mail: sync failed")],
      ["plaid", new Error("plaid transactions_sync failed: 400 ITEM_LOGIN_REQUIRED")],
      ["simplefin", new Error("simplefin: account fetch returned 403")],
      ["whoop", new Error("whoop: /v2/recovery returned 503")],
      ["google", new TokenEndpointError(400, "invalid_grant", "Token has been expired or revoked.")],
      ["microsoft", new RetryableError("microsoft: delta fetch returned 504")],
    ] as const) {
      expect(recordedMessage(provider, "conn-1", err), (err as Error).message).toBe((err as Error).message);
    }
    expect(logged).toEqual([]);
  });

  // Mutation: recordedMessage keeps the message of anything (the shape before review B3) → red.
  it("records everything else as the fixed sentence, with the detail in the log (masked)", () => {
    for (const [provider, err] of [
      ["plaid", Object.assign(new Error(DRIVER), { code: "ECONNREFUSED" })],
      ["gmail", new SecretAuthError("vault: the key file /srv/postern/.pci/master.key does not open this ref")],
      ["google", new ConfigError("oauth provider 'google' is not configured: set its client_id in the Console (or GOOGLE_CLIENT_ID)")],
      ["gmail", new TypeError("Cannot read properties of undefined (reading 'uid')")],
      ["plaid", new Error("deletion record missing externalId")],
      ["plaid", new Error("google: request failed")], // another provider's name is not this provider's sentence
      ["fakeprov", new Error("fakeprov: anything")], // a provider with no declaration has no sentences
    ] as const) {
      expect(recordedMessage(provider, "conn-2", err), (err as Error).message).toBe(INTERNAL_ERROR_MESSAGE);
    }
    const log = logged.join("");
    expect(log).toContain("db-7.internal.invalid:6543");
    expect(log).toContain('connection "conn-2"'); // tied to the connection
    expect(log).not.toContain("invented-pass"); // a connection string's password never reaches the log
  });

  it("every registered provider declares how its sentences begin, and the declaration matches its real messages", () => {
    for (const p of PROVIDER_RETRYABILITY) expect(p.sentence, p.provider).toBeInstanceOf(RegExp);
    expect(isSourceSentence("gmail", new Error(AUTH_REFUSED_MESSAGE))).toBe(true);
    expect(isSourceSentence("apple", new Error("apple: calendar list of changes too long — x"))).toBe(true);
    expect(isSourceSentence("home_assistant", new Error("home assistant: missing token"))).toBe(true);
    expect(isSourceSentence("plaid", "plaid: a string, not an error")).toBe(false);
  });
});
