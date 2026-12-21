// What a failed sync RECORDS for the person (connectors.last_error, which describe_context, fetch_live's
// errors[], "Sync now" and the Console all serve) — small-debts item 3, review B3. The rule of
// src/core/errors.ts holds here too: a sentence written for the person reaches them; anything else a sync
// can throw (the database, the vault, a bug in Postern) is recorded as the one fixed sentence, and its
// detail goes to the server's log.
//
// THE CLOSED LIST of "a sentence for the person", stated here and nowhere else:
//  - the classes a connector or the token endpoint raise to say something about the source:
//    RetryableError (the connector's own passing fault, in its words), DavRefusedError (a DAV refusal,
//    in the connector's words) and TokenEndpointError (the token endpoint's answer: a status, an OAuth
//    code and the provider's own description);
//  - a message that begins with its provider's own name, as the provider declares it (`sentence` in
//    PROVIDER_RETRYABILITY, src/sync/retryability.ts): every sentence a connector writes about its source
//    starts that way ("gmail: sign-in refused — …", "plaid transactions_sync failed: 400 …"), and nothing
//    from a driver, the vault or the runtime does.
// Anything else is internal, ConfigError included (the app setup: the operator reads it in the log, as at
// the agent edges). Matched by name, never instanceof, for the reason in retryability.ts's header.
//
// Rows written before this rule keep their old last_error until their next run records again (a held
// connection's next run is its daily attempt, src/sync/scheduler.ts). History is not rewritten.

import { RetryableError } from "./errors.js";
import { PROVIDER_RETRYABILITY } from "./retryability.js";
import { INTERNAL_ERROR_MESSAGE, logInternalSyncError } from "../core/errors.js";

/** The classes whose message is a sentence about the source (see the header). */
const SENTENCE_CLASSES: ReadonlySet<string> = new Set(["RetryableError", "DavRefusedError", "TokenEndpointError"]);

const SENTENCE_OF: ReadonlyMap<string, RegExp> = new Map(PROVIDER_RETRYABILITY.map((p) => [p.provider, p.sentence]));

function namesOf(err: unknown): string[] {
  if (err == null || typeof err !== "object") return [];
  const out: string[] = [];
  const own = (err as { name?: unknown }).name;
  if (typeof own === "string") out.push(own);
  const ctor = (err as { constructor?: { name?: unknown } }).constructor;
  if (typeof ctor?.name === "string") out.push(ctor.name);
  return out;
}

/** Is this thrown value a sentence for the person (the closed list above)? */
export function isSourceSentence(provider: string, err: unknown): boolean {
  if (err instanceof RetryableError) return true;
  if (!(err instanceof Error)) return false;
  if (namesOf(err).some((n) => SENTENCE_CLASSES.has(n))) return true;
  const sentence = SENTENCE_OF.get(provider);
  return sentence != null && sentence.test(err.message);
}

/**
 * The text a failed sync records for `err`: its own message when it is a sentence for the person, else the
 * fixed sentence, with the detail written to the log tied to the connection. (markError masks what is kept.)
 */
export function recordedMessage(provider: string, connectionId: string, err: unknown): string {
  if (isSourceSentence(provider, err)) return (err as Error).message;
  logInternalSyncError(provider, connectionId, err);
  return INTERNAL_ERROR_MESSAGE;
}
