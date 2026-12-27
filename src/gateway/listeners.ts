// The addresses and ports that THIS PROCESS's own edges listen on, as the operating system bound them
// (docs/specs/an-agent-on-the-same-machine-is-told.design.md §3). The sender reads them so that it never calls
// an address of this machine at a port where one of Postern's own edges listens on that address or on all
// addresses (src/wake/address.ts). Each edge records its server when it is created (src/bootstrap.ts,
// src/rest/index.ts, src/mcp/http.ts); the entry is made from `server.address()` once the socket is bound,
// never from the configured host, and it goes when the server closes. Another Postern process's edges are
// not known here: TLS and the callback mark (src/gateway/callback-mark.ts) cover those.

import type { Server } from "node:net";

/** One bound edge: the address as the system reports it (`0.0.0.0` or `::` for all addresses) and its port. */
export interface Listener {
  readonly address: string;
  readonly port: number;
}

const bound = new Set<Listener>();
let seam: readonly Listener[] | null = null;

/** Record `server` as an edge of this process once it listens, and forget it when it closes. */
export function recordListener(server: Server): void {
  let entry: Listener | null = null;
  server.on("listening", () => {
    const a = server.address();
    if (entry) bound.delete(entry);
    entry = a !== null && typeof a === "object" ? { address: a.address, port: a.port } : null;
    if (entry) bound.add(entry);
  });
  server.on("close", () => {
    if (entry) bound.delete(entry);
    entry = null;
  });
}

/** The edges of this process that listen now. */
export function ownListeners(): readonly Listener[] {
  return seam ?? [...bound];
}

/** Test seam: the edges of this process (null: the recorded ones). */
export function __setListenersForTests(list: readonly Listener[] | null): void {
  seam = list;
}
