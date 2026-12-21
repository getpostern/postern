// Wake-up routes (design note §17; plan, "The person can see and stop it") — the Console's view of what
// agents asked to be told, its hand on each saved request, and the setting for private callback origins.
//
//   GET    /api/wake-ups[?agent=]       -> { requests: WakeUpRequest[] }
//   POST   /api/wake-ups/:id/pause      -> WakeUpRequest
//   POST   /api/wake-ups/:id/resume     -> WakeUpRequest
//   DELETE /api/wake-ups/:id            -> { removed: true, told }
//   GET    /api/private-origins         -> { origins }
//   POST   /api/private-origins         -> { origins }   (body { origins: string[] }, replaces the list)
//
// ALL ARE localOnly admin routes, behind the cross-site guard like every route without a bearer (ADR 0044),
// and the one body is read only when it is declared JSON (withBody in src/rest/index.ts). They act for this
// installation's one user; an id that is not a live request of that user is a 404, whoever's it is.
// No answer carries a secret, a callback path, a position or a vault ref. Every change is audited as the
// operator, fire-and-forget, with the origin only.

import { resolveLocal } from "../auth/resolve.js";
import { auditAdmin } from "../core/lifecycle.js";
import { listWakeUps, pauseWakeUp, removeWakeUp, resumeWakeUp } from "../wake/console.js";
import { OriginRefusal, readPrivateOrigins, replacePrivateOrigins } from "../wake/origins.js";
import { sendJson, ValidationError, type RouteContext } from "./router.js";

/** GET /api/wake-ups — every live saved request of this installation, or of one agent (`?agent=`). */
export async function listWakeUpsRoute(ctx: RouteContext): Promise<void> {
  const auth = await resolveLocal();
  const agent = ctx.query.get("agent");
  sendJson(ctx.res, 200, { requests: await listWakeUps(auth.userId, agent ? agent : undefined) });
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

/** DELETE /api/wake-ups/:id — removed at once, with its secrets; its agent is told once (`told`). */
export async function removeWakeUpRoute(ctx: RouteContext): Promise<void> {
  const auth = await resolveLocal();
  const id = ctx.params.id;
  const r = await removeWakeUp(auth.userId, id);
  auditAdmin(auth.userId, "wake_remove", { request: id, agent: r.agentId, origin: r.origin, told: r.told }, "ok");
  sendJson(ctx.res, 200, { removed: true, told: r.told });
}

/** GET /api/private-origins — the person's list of private callback origins (empty by default). */
export async function getPrivateOriginsRoute(ctx: RouteContext): Promise<void> {
  sendJson(ctx.res, 200, { origins: await readPrivateOrigins() });
}

/** POST /api/private-origins — replace the list; a refused entry is a 400 with the sentence that says why. */
export async function setPrivateOriginsRoute(ctx: RouteContext, body: unknown): Promise<void> {
  const auth = await resolveLocal();
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new ValidationError('body must be {"origins": [...]}');
  const extra = Object.keys(body).filter((k) => k !== "origins");
  if (extra.length > 0) throw new ValidationError(`unknown body field(s): ${extra.join(", ")} (only 'origins')`);
  let saved;
  try {
    saved = await replacePrivateOrigins((body as { origins?: unknown }).origins);
  } catch (e) {
    if (e instanceof OriginRefusal) throw new ValidationError(e.message);
    throw e;
  }
  if (saved.added.length > 0 || saved.removed.length > 0) {
    auditAdmin(auth.userId, "set_private_origins", { added: saved.added, removed: saved.removed }, "ok");
  }
  sendJson(ctx.res, 200, { origins: saved.origins });
}
