// Wake-up routes (design note §17; plan, "The person can see and stop it") — the Console's view of what
// agents asked to be told, its hand on each saved request, and the setting for private callback origins.
//
//   GET    /api/wake-ups[?agent=]       -> { requests: WakeUpRequest[], streams: StreamView[], refusedAttempts: RefusedAttempt[] }
//   DELETE /api/wake-ups/streams/:id    -> { ended: true }  (a stream THIS process holds)
//   POST   /api/wake-ups/:id/pause      -> WakeUpRequest
//   POST   /api/wake-ups/:id/resume     -> WakeUpRequest
//   DELETE /api/wake-ups/:id            -> { removed: true }
//   GET    /api/private-origins         -> { origins, thisComputer: [{ origin, address }] }
//   POST   /api/private-origins         -> { origins }   (body { origins: string[], confirmed?: string[] },
//                                                        replaces the list; 409 { error, confirm } for a new
//                                                        entry that is this computer and is not confirmed)
//
// ALL ARE localOnly admin routes, behind the cross-site guard like every route without a bearer (ADR 0044),
// and the one body is read only when it is declared JSON (withBody in src/rest/index.ts). They act for this
// installation's one user; an id that is not a live request of that user is a 404, whoever's it is.
// No answer carries a secret, a callback path, a position or a vault ref. Every change is audited as the
// operator, fire-and-forget, with the origin only.

import { resolveLocal } from "../auth/resolve.js";
import { auditAdmin } from "../core/lifecycle.js";
import { listRefusedAttempts, listWakeUps, pauseWakeUp, removeWakeUp, resumeWakeUp } from "../wake/console.js";
import { endStream, listStreams } from "../mcp/events.js";
import { NotFoundError } from "../core/errors.js";
import { OriginRefusal, OriginsNeedConfirmation, readPrivateOrigins, replacePrivateOrigins, thisComputerNow } from "../wake/origins.js";
import { sendJson, ValidationError, type RouteContext } from "./router.js";

/**
 * GET /api/wake-ups — every live saved request of this installation, or of one agent (`?agent=`), and the open
 * streams that THIS process holds: a stream lives in the memory of the one process that serves it, so a stream
 * held by another Postern process (a stdio process an agent started, another server) is not in the list.
 */
export async function listWakeUpsRoute(ctx: RouteContext): Promise<void> {
  const auth = await resolveLocal();
  const agent = ctx.query.get("agent") || undefined;
  sendJson(ctx.res, 200, {
    requests: await listWakeUps(auth.userId, agent),
    streams: listStreams(auth.userId, agent),
    refusedAttempts: await listRefusedAttempts(auth.userId, agent),
  });
}

/** The one answer for a stream id this process does not hold for this user: unknown, ended, or another's. */
const NO_STREAM = "no such open stream here: it may have ended";

/** DELETE /api/wake-ups/streams/:id — end one stream this process holds, with `terminated`; the agent can open another. */
export async function endStreamRoute(ctx: RouteContext): Promise<void> {
  const auth = await resolveLocal();
  const id = ctx.params.id;
  const agent = listStreams(auth.userId).find((s) => s.id === id)?.agentId;
  if (agent === undefined || !endStream(auth.userId, id)) throw new NotFoundError(NO_STREAM);
  auditAdmin(auth.userId, "wake_end_stream", { stream: id, agent }, "ok");
  sendJson(ctx.res, 200, { ended: true });
}

/** POST /api/wake-ups/:id/pause — no more wake-ups until resumed; the request stays. */
export async function pauseWakeUpRoute(ctx: RouteContext): Promise<void> {
  const auth = await resolveLocal();
  const r = await pauseWakeUp(auth.userId, ctx.params.id);
  auditAdmin(auth.userId, "wake_pause", { request: r.id, agent: r.agentId, origin: r.delivery.origin }, "ok");
  sendJson(ctx.res, 200, r);
}

/** POST /api/wake-ups/:id/resume — the pause lifted; what matched meanwhile is told at the interval's pace. */
export async function resumeWakeUpRoute(ctx: RouteContext): Promise<void> {
  const auth = await resolveLocal();
  const r = await resumeWakeUp(auth.userId, ctx.params.id);
  auditAdmin(auth.userId, "wake_resume", { request: r.id, agent: r.agentId, origin: r.delivery.origin }, "ok");
  sendJson(ctx.res, 200, r);
}

/** DELETE /api/wake-ups/:id — the request ends at once; Postern tries to tell its agent, as for every end. */
export async function removeWakeUpRoute(ctx: RouteContext): Promise<void> {
  const auth = await resolveLocal();
  const id = ctx.params.id;
  const r = await removeWakeUp(auth.userId, id);
  auditAdmin(auth.userId, "wake_remove", { request: id, agent: r.agentId, origin: r.origin }, "ok");
  sendJson(ctx.res, 200, { removed: true });
}

/**
 * GET /api/private-origins — the person's list of private callback origins (empty by default), and which of
 * them are this computer now (`thisComputer`, looked up as the list is read; a lookup that fails marks nothing).
 */
export async function getPrivateOriginsRoute(ctx: RouteContext): Promise<void> {
  const origins = await readPrivateOrigins();
  sendJson(ctx.res, 200, { origins, thisComputer: await thisComputerNow(origins) });
}

/**
 * POST /api/private-origins — replace the list; a refused entry is a 400 with the sentence that says why. A
 * new entry that is this computer is stored only when `confirmed` names it: otherwise nothing is stored, and
 * the answer is a 409 that names each such entry and its address, so the Console can say what listing it
 * means before the person decides (docs/specs/an-agent-on-the-same-machine-is-told.design.md §5).
 */
export async function setPrivateOriginsRoute(ctx: RouteContext, body: unknown): Promise<void> {
  const auth = await resolveLocal();
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new ValidationError('body must be {"origins": [...]}');
  const extra = Object.keys(body).filter((k) => k !== "origins" && k !== "confirmed");
  if (extra.length > 0) throw new ValidationError(`unknown body field(s): ${extra.join(", ")} (only 'origins' and 'confirmed')`);
  const { origins, confirmed } = body as { origins?: unknown; confirmed?: unknown };
  let saved;
  try {
    saved = await replacePrivateOrigins(origins, confirmed);
  } catch (e) {
    if (e instanceof OriginRefusal) throw new ValidationError(e.message);
    if (e instanceof OriginsNeedConfirmation) {
      sendJson(ctx.res, 409, { error: e.message, confirm: e.entries });
      return;
    }
    throw e;
  }
  if (saved.added.length > 0 || saved.removed.length > 0) {
    auditAdmin(auth.userId, "set_private_origins", { added: saved.added, removed: saved.removed }, "ok");
  }
  sendJson(ctx.res, 200, { origins: saved.origins });
}
