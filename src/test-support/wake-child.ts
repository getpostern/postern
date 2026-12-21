// Test-only: a second Postern process for the webhook way's database tests (src/wake/processes.db.test.ts).
// It runs the real matcher and the real sender against the test database, on the test's network (every
// test name resolves to a test address routed to the test's receiver on loopback), until it is killed.
// Run by the test with `node --import tsx`; never imported. It sets no database setting of its own: it
// inherits the test's environment.

import { __setWakeNetworkForTests } from "../wake/network.js";
import { __setLeaseForTests, __setRetryDelaysForTests, sendDue } from "../wake/queue.js";
import { tick } from "../wake/matcher.js";
import { TestNet, NAMES, PUBLIC_A } from "./wake-net.js";

const port = Number(process.env.WAKE_CHILD_PORT);
const net = new TestNet({ ca: process.env.WAKE_CHILD_CA ?? "", key: "", cert: "" });
for (const n of NAMES) net.answer(n, [PUBLIC_A]);
net.route(PUBLIC_A, port);
__setWakeNetworkForTests(net);
if (process.env.WAKE_CHILD_LEASE_MS) __setLeaseForTests(Number(process.env.WAKE_CHILD_LEASE_MS));
if (process.env.WAKE_CHILD_RETRY_MS) __setRetryDelaysForTests(Array(4).fill(Number(process.env.WAKE_CHILD_RETRY_MS)));

let stopped = false;
process.on("SIGTERM", () => {
  stopped = true;
});
const loop = async () => {
  while (!stopped) {
    try {
      await tick();
      await sendDue();
    } catch {
      // the next round
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  process.exit(0);
};
process.stdout.write("ready\n");
void loop();
