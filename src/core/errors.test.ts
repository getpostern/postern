// The detail of an internal error goes to the server's log and the audit row (small-debts item 3), masked
// as the audit masks free text (review B3: a driver's message can carry a connection string). DB-free.
// All values are invented.

import { describe, it, expect } from "vitest";
import { errorDetail, InternalCallError } from "./errors.js";

describe("errorDetail masks what a driver or a library can carry", () => {
  // Mutation: errorDetail without redactText → each secret below reaches deny_reason and the log.
  it("a connection string's password, a password pair, a bearer token, a key pair", () => {
    const cases: [string, string][] = [
      ["connect failed for postgres://pci:invented-pass@db-7.internal.invalid:6543/pci", "invented-pass"],
      ["host=db-7.internal.invalid port=6543 user=pci password=invented-pass2 dbname=pci", "invented-pass2"],
      ["upstream said: Authorization: Bearer invented-token-3", "invented-token-3"],
      ["bad request (api_key: invented-key-4)", "invented-key-4"],
    ];
    for (const [message, secret] of cases) {
      const detail = errorDetail(new Error(message));
      expect(detail, message).not.toContain(secret);
      expect(detail).toContain("[redacted]");
    }
    // What is not a secret stays, so the operator can still read the cause.
    expect(errorDetail(new Error("connect ECONNREFUSED db-7.internal.invalid:6543"))).toBe("Error: connect ECONNREFUSED db-7.internal.invalid:6543");
  });

  it("reads through the edge's wrapper, and caps one line at 500 characters", () => {
    expect(errorDetail(new InternalCallError(new Error("password=invented-5")))).toBe("Error: password=[redacted]");
    expect(errorDetail(new Error("x".repeat(900))).length).toBeLessThanOrEqual(501);
  });
});
