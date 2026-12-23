// What a mail connection reads into each answer a server can give to LOGIN (small-debts item 1, review B1)
// — DB-free. The REAL imapflow talks to a local fake IMAP server that answers LOGIN as Gmail does; the
// REAL classifier then says whether the scheduler stops polling. Only `NO [AUTHENTICATIONFAILED]` says
// that this credential is not valid; a limit, an outage or a sign-in check must keep polling, or a
// working connection is held. All values are invented.

import { describe, it, expect, afterAll } from "vitest";
import { createServer, type Server, type Socket } from "node:net";
import { ImapFlow } from "imapflow";
import { AUTH_REFUSED_MESSAGE, GmailConnector } from "./gmail.js";
import { IcloudMailConnector } from "./icloud-mail.js";
import { explainSyncError } from "../sync/retryability.js";

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

/** A fake IMAP server that answers LOGIN with `loginAnswer` (and logs out cleanly). */
async function fakeImap(loginAnswer: string): Promise<number> {
  const srv = createServer((sock: Socket) => {
    // No AUTH= capability, so imapflow sends LOGIN (the command whose answer is under test).
    sock.write("* OK [CAPABILITY IMAP4rev1] fake ready\r\n");
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      for (let i = buf.indexOf("\r\n"); i >= 0; i = buf.indexOf("\r\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const [tag, cmd] = line.split(" ");
        if (/^CAPABILITY$/i.test(cmd)) sock.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
        else if (/^LOGIN$/i.test(cmd)) sock.write(`${tag} ${loginAnswer}\r\n`);
        else if (/^LOGOUT$/i.test(cmd)) {
          sock.write(`* BYE\r\n${tag} OK bye\r\n`);
          sock.end();
        } else sock.write(`${tag} BAD unknown\r\n`);
      }
    });
    sock.on("error", () => {});
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return (srv.address() as { port: number }).port;
}

/** The answers: Gmail's refusal of a wrong app password, then four that are not about the credential. */
const ANSWERS: ReadonlyArray<{ label: string; answer: string; refused: boolean }> = [
  { label: "a wrong app password", answer: "NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)", refused: true },
  { label: "too many connections", answer: "NO [ALERT] Too many simultaneous connections. (Failure)", refused: false },
  { label: "a bandwidth limit", answer: "NO [ALERT] Account exceeded command or bandwidth limits. (Failure)", refused: false },
  { label: "a temporary system error", answer: "NO [UNAVAILABLE] Temporary System Error", refused: false },
  { label: "a sign-in check", answer: "NO [WEBALERT https://accounts.example.invalid/x] Web login required.", refused: false },
  { label: "a bare BAD", answer: "BAD unknown", refused: false },
];

async function thrownBy(run: AsyncIterable<unknown>): Promise<unknown> {
  try {
    for await (const _ of run) void _;
  } catch (e) {
    return e;
  }
  throw new Error("the sync did not fail");
}

let n = 0;
const ctx = () => ({ userId: "u", connectionId: `c-${++n}`, sector: "mail", username: `someone${n}@example.invalid`, secret: "invented-app-pass", cursor: null }) as never;

describe("Gmail mail: only AUTHENTICATIONFAILED is a refused credential", () => {
  // Mutation: isImapAuthRefusal accepts any server response text again (the reviewed shape) → the four
  // non-credential answers read as refused, and the scheduler would hold a working connection.
  for (const { label, answer, refused } of ANSWERS) {
    it(`LOGIN answered "${answer}" (${label}) → ${refused ? "refused: the scheduler holds it" : "not refused: it keeps polling"}`, async () => {
      const port = await fakeImap(answer);
      const gmail = new GmailConnector((opts) => new ImapFlow({ ...opts, host: "127.0.0.1", port, secure: false, logger: false }) as never);
      const err = await thrownBy(gmail.sync(ctx()));
      expect((err as Error).message).toBe(refused ? AUTH_REFUSED_MESSAGE : "gmail: sync failed");
      expect(explainSyncError("gmail", err)).toEqual({ class: "terminal", refused, needsPerson: refused });
    }, 20_000);
  }
});

describe("iCloud mail: no answer to LOGIN is read as a refusal (its messages cannot tell them apart)", () => {
  for (const { label, answer } of ANSWERS) {
    it(`LOGIN answered "${answer}" (${label}) → "icloud-mail: sync failed", not refused`, async () => {
      const port = await fakeImap(answer);
      const icloud = new IcloudMailConnector((opts) => new ImapFlow({ ...opts, host: "127.0.0.1", port, secure: false, logger: false }) as never);
      const err = await thrownBy(icloud.sync(ctx()));
      expect((err as Error).message).toBe("icloud-mail: sync failed");
      expect(explainSyncError("apple", err)).toEqual({ class: "terminal", refused: false, needsPerson: false });
    }, 20_000);
  }
});
