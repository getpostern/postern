// The claims a COMPOSITE connector makes (apple.ts, gmail-account.ts): the ones its parts declare.
//
// The runner checks every claim against the REGISTERED connector's policy (src/changes/claim.ts), and a
// composite is what is registered, while its parts are what write. So a composite declares, per object,
// exactly what the part that writes that object declares, and nothing else. Each object has one part
// (the composite routes records by object), so two parts that both declare one object are a wiring
// mistake, refused here rather than merged.

import type { Connector, SyncPolicy } from "./types.js";

type Claims = NonNullable<SyncPolicy["claims"]>;

/** The parts' declared claims, per object; undefined when no part declares any. Throws on an object two parts declare. */
export function partClaims(parts: readonly Pick<Connector, "policy">[]): Claims | undefined {
  const out: Record<string, Claims[string]> = {};
  for (const part of parts) {
    for (const [object, kinds] of Object.entries(part.policy.claims ?? {})) {
      if (Object.hasOwn(out, object)) throw new Error(`composite connector: two parts declare claims on '${object}'`);
      out[object] = kinds;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** `base` with the parts' claims in place of its own (none left out: the parts are the only writers). */
export function withPartClaims(base: SyncPolicy, parts: readonly Pick<Connector, "policy">[]): SyncPolicy {
  const { claims: _own, ...rest } = base;
  const claims = partClaims(parts);
  return claims === undefined ? rest : { ...rest, claims };
}
