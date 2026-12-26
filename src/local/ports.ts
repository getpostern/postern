// A port that is taken must stop a start before anything runs. The gateway itself would not say so well: the
// REST edge logs and goes on without the Console (src/bootstrap.ts), and the agent edge has no handler for a
// taken port (src/mcp/http.ts). So the command binds each port once, on the address the gateway will use,
// and lets it go.

import { createServer } from "node:net";
import { LocalRefusal } from "./home.js";

/** The address the gateway binds by default: this machine only. The command never sets another. */
export const LOOPBACK = "127.0.0.1";

type Bind = "free" | "taken" | "no-such-address";

function tryBind(port: number, host: string): Promise<Bind> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", (err: NodeJS.ErrnoException) =>
      resolve(err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT" ? "no-such-address" : "taken"),
    );
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve("free")));
  });
}

/**
 * Is `port` free on both loopback addresses? The gateway binds 127.0.0.1, but the address it prints and the
 * OAuth return address say `localhost`, which a browser may send to [::1] first: another program there would
 * get the Console's traffic. A machine without IPv6 has no [::1] to take.
 */
export async function portIsFree(port: number): Promise<boolean> {
  for (const host of [LOOPBACK, "::1"]) {
    // Two starts at the same instant each bind the port for a moment to test it: a port that is taken only
    // by such a test is free again a moment later. Taken three times in 300 ms is taken.
    let r = await tryBind(port, host);
    for (let i = 0; i < 3 && r === "taken"; i++) {
      await new Promise((ok) => setTimeout(ok, 100));
      r = await tryBind(port, host);
    }
    if (r === "taken") return false;
  }
  return true;
}

export async function checkPorts(
  ports: { name: string; setting: string; port: number }[],
  settingsFile: string,
): Promise<void> {
  for (const p of ports) {
    if (p.port === 0) continue; // that edge is off
    if (!(await portIsFree(p.port))) {
      throw new LocalRefusal(
        `Port ${p.port} on this machine's loopback (127.0.0.1 or [::1]) (${p.name}) is taken by another program. ` +
          `Set ${p.setting} to a free port in ${settingsFile}, one KEY=VALUE per line (you may create that file ` +
          `by hand before the first start), or stop that program. Nothing was changed.`,
      );
    }
  }
}
