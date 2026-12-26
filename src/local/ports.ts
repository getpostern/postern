// A port that is taken must stop a start before anything runs. The gateway itself would not say so well: the
// REST edge logs and goes on without the Console (src/bootstrap.ts), and the agent edge has no handler for a
// taken port (src/mcp/http.ts). So the command binds each port once, on the address the gateway will use,
// and lets it go.

import { createServer } from "node:net";
import { LocalRefusal } from "./home.js";

/** The address the gateway binds by default: this machine only. The command never sets another. */
export const LOOPBACK = "127.0.0.1";

export function portIsFree(port: number, host = LOOPBACK): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

export async function checkPorts(ports: { name: string; setting: string; port: number }[]): Promise<void> {
  for (const p of ports) {
    if (p.port === 0) continue; // that edge is off
    if (!(await portIsFree(p.port))) {
      throw new LocalRefusal(
        `Port ${p.port} on ${LOOPBACK} (${p.name}) is taken by another program. Set ${p.setting} to a free port ` +
          `in settings.env of the Postern home folder, or stop that program. Nothing was changed.`,
      );
    }
  }
}
