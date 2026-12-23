// The errors whose text is written for the caller, and the one sentence every other error becomes
// (docs/specs/small-debts-2026-12.md, item 3). This module is the ONE place the line is drawn: the MCP
// edges (session, stateless, stdio: src/mcp/server.ts withEdge) and the REST read mirror
// (src/rest/mirror.ts, src/rest/router.ts) all read CALLER_ERRORS, and nothing else.
//
// A caller's error is raised on purpose, and its message names only what the caller sent or may know: a
// sector it was refused, a field the schema does not have, a record that is not there. Agents rely on
// those sentences. Any other error, whatever it says, reaches the caller as INTERNAL_ERROR_MESSAGE: a
// driver's message carries a host and a port, a path or SQL text, and an agent's own input can cause such
// an error deep in the core. The detail goes to the server's log and to the call's audit row instead.
//
// The list is CLOSED. An error class added later is internal until someone adds it here, with its reason.
//
// The same line holds for what a sync RECORDS (connectors.last_error, served by describe_context, fetch_live's
// errors[] and the Console): src/sync/recorded.ts keeps a connector's own sentence and records everything
// else as INTERNAL_ERROR_MESSAGE, with the detail in the log.
//
// A LEAF module on purpose (it imports only the auth error and the audit's text redactor, both leaves): the
// classes below used to live in query.ts,
// context.ts and changes.ts, which many suites replace with whole-module mocks. A class imported from a
// mocked module is `undefined`, and `x instanceof undefined` throws inside a catch block. Those modules
// re-export the classes from here, so every existing import keeps working.

import { AccessDenied } from "../auth/errors.js";
import { redactText } from "../audit/redact.js";

/**
 * Every input-validation failure on the read path. Messages name the field/op and what's allowed so
 * agents can self-correct; the REST edge maps it to a 400, MCP answers it as the tool's error text.
 */
export class QueryValidationError extends Error {
  override name = "QueryValidationError";
}

/** Resource absent: no active connection in the sector, or no row with that id. (REST: 404.) */
export class NotFoundError extends Error {
  override name = "NotFoundError";
}

/**
 * The source/connector could not serve a live request (e.g. HA WS not connected). (REST: 502.) Its text
 * is the source's or the connector's own words; a failure of Postern's own machinery on the way (the
 * vault, the database) is not wrapped in it (src/core/context.ts fetchLiveRecord).
 */
export class FetchLiveUnavailableError extends Error {
  override name = "FetchLiveUnavailableError";
}

/**
 * The cursor key. Resolving the vault's master key can fail (a key file of the wrong length, a file that
 * cannot be read or written, a malformed PCI_MASTER_KEY), and those errors name the key file's path. An
 * agent gets one fixed sentence instead; the operator's log gets the cause. (REST: 503.)
 */
export class CursorKeyUnavailable extends Error {
  override name = "CursorKeyUnavailable";
  /** `what`: the read that is unavailable, in words true for its caller (a health read is not get_changes). */
  constructor(what = "get_changes") {
    super(`${what} is unavailable: Postern cannot read its vault key. Tell the person who runs Postern.`);
  }
}

/**
 * THE CLOSED LIST. Each entry, and why its text is for the caller:
 *  - AccessDenied: the refusal names the sector the caller asked for, or its own key's state (unknown,
 *    revoked, expired, rotated), and a hint of what it can do instead.
 *  - QueryValidationError: the caller's own input was wrong; the text names the field or operator.
 *  - NotFoundError: what the caller asked for is not there (a sector with no connection, an id).
 *  - FetchLiveUnavailableError: the source refused or could not serve a live read, in its own words.
 *  - CursorKeyUnavailable: a fixed sentence, written for the caller, that hides the cause by design.
 *
 * Deliberately NOT on it, so their text never reaches a caller: anything from the database driver or
 * the network; the vault's errors (SecretAuthError, SecretNotFound, MasterKeyError, VaultKeyError name
 * key files and refs); ConfigError (the operator's app setup, named by environment variable; the
 * loopback admin routes still show it to the operator, src/rest/router.ts); TokenEndpointError and the
 * connectors' own errors (the sync path keeps them in last_error; a live read wraps them in
 * FetchLiveUnavailableError); ConflictError (the loopback admin verbs only); and the REST edge's own
 * transport errors (src/rest/router.ts: their text is fixed or about the request's shape).
 * An action's stated outcome (ADR 0038: completed | unconfirmed | failed) is a RESULT, not a thrown
 * error, and is not filtered here.
 */
export const CALLER_ERRORS: readonly (abstract new (...args: never[]) => Error)[] = [
  AccessDenied,
  QueryValidationError,
  NotFoundError,
  FetchLiveUnavailableError,
  CursorKeyUnavailable,
];

/** Is this one of the caller's errors (CALLER_ERRORS), whose text the caller may read? */
export function isCallerError(err: unknown): err is Error {
  return CALLER_ERRORS.some((C) => err instanceof C);
}

/**
 * What the caller gets for every other error, and what a sync records for one. Fixed: nothing in it comes
 * from the error. One sentence for every edge and every recorded failure.
 */
export const INTERNAL_ERROR_MESSAGE =
  "internal error: something failed inside Postern. Tell the person who runs Postern; its log has the detail.";

/** An internal error on its way to an edge's answer: the fixed sentence outside, the cause kept for the log. */
export class InternalCallError extends Error {
  override name = "InternalCallError";
  constructor(readonly inner: unknown) {
    super(INTERNAL_ERROR_MESSAGE);
  }
}

/**
 * The detail of an error, for the server's log and the audit row: its name and message, on one capped line,
 * masked as the audit masks free text (src/audit/redact.ts redactText: a driver's message can carry a
 * connection string with its password).
 */
export function errorDetail(err: unknown): string {
  const e = err instanceof InternalCallError ? err.inner : err;
  let text: string;
  if (e instanceof Error) text = `${e.name}: ${e.message}`;
  else {
    try {
      text = String(e);
    } catch {
      text = "(an error that cannot be printed)";
    }
  }
  text = redactText(text);
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

/** Write the detail of an internal error that a sync recorded as INTERNAL_ERROR_MESSAGE, tied to its connection. */
export function logInternalSyncError(provider: string, connectionId: string, err: unknown): void {
  try {
    process.stderr.write(
      `[pci-gateway] internal error in a sync of ${JSON.stringify(provider)}, connection ${JSON.stringify(connectionId.slice(0, 64))}: ${JSON.stringify(errorDetail(err))}\n`,
    );
  } catch {
    // the log must never be the thing that breaks the sync
  }
}

/**
 * Write an internal error's detail to stderr (never stdout: it is the MCP stdio channel), tied to the call:
 * the edge, what was called, and the request id the audit row also carries. JSON-quoted, so a message or a
 * client-chosen id cannot break the line.
 */
export function logInternalError(edge: string, call: string, requestId: string | null, err: unknown): void {
  const id = requestId == null ? "null" : JSON.stringify(requestId.slice(0, 64));
  try {
    process.stderr.write(`[pci-gateway] internal error on ${edge} ${JSON.stringify(call)}, request_id ${id}: ${JSON.stringify(errorDetail(err))}\n`);
  } catch {
    // the log must never be the thing that breaks the answer
  }
}
