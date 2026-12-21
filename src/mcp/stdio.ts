import { PassThrough, Writable, type Readable } from "node:stream";
import { ReadBuffer, isJSONRPCRequest, isJSONRPCResponse, type JSONRPCMessage, type Transport } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { resolveLocal } from "../auth/index.js";
import { audit } from "../audit/index.js";
import { buildServer } from "./server.js";

/** Requests answered only when their stream ends: they never hold the end of input (see below). */
const HELD_OPEN: ReadonlySet<string> = new Set(["subscriptions/listen", "events/stream"]);

/**
 * The local stdio edge: the operator's AuthContext (the box owner, all sectors) over this process's own
 * stdin and stdout. `stdin`/`stdout` are a test seam; production passes neither.
 *
 * END OF INPUT. The 2.x transport closes itself when its input ends, and aborts what is in flight: a
 * one-shot script that pipes `initialize`, `tools/list` and a `tools/call` into Postern and closes its
 * end would get two answers, while the call still ran and was audited. The 1.x transport never closed
 * at all. The property kept here: every request read before the end of input gets its answer on stdout,
 * and only then does the transport see the end and close — quietly (nothing logged, no exit; the HTTP
 * and REST edges and the pool hold the process up). In the container stdin is not open, nothing is in
 * flight, and it closes at once. Shutdown's `close()` is safe afterwards.
 *
 * HOW. The transport reads from a pass-through that carries the real input byte for byte, except its
 * end, which is held while a request is unanswered. Requests are counted with the package's own line
 * reader and message parser, so this side counts exactly the messages the transport will dispatch; an
 * answer is counted when its line has been handed to the real stdout. A request the server never
 * answers would hold the transport open, as the 1.x transport always stayed open; every request this
 * server serves is answered (tool calls within their own bounded waits).
 *
 * BOTH ERAS. The connection is served by the package's `serveStdio`: its opening message decides the
 * era and pins one instance from the same factory for the connection's life. A client of an older
 * revision opens with `initialize` (or any message without the 2026-07-28 envelope) and is served
 * exactly as a hand-wired stdio server serves it; a 2026-07-28 client opens with `server/discover`.
 * Both get the same eight tools as the operator. Modern instances advertise no list changes; a listen is
 * acknowledged with nothing to deliver, but on stdio the package keeps it registered until the
 * connection ends (it does not close it at once as its HTTP entry does). That is per connection, local,
 * and the operator's own — no revoke applies to it — and bounded by the package's per-connection cap.
 *
 * `closed` settles when the transport ends, for whoever needs to know (a test); nothing in the boot
 * path waits on it.
 */
export async function startStdioEdge(
  io: { stdin?: Readable; stdout?: NodeJS.WritableStream } = {},
): Promise<{ close(): Promise<void>; closed: Promise<void> }> {
  const source = io.stdin ?? process.stdin;
  const sink = io.stdout ?? process.stdout;

  const unanswered = new Map<string, number>();
  const idKey = (id: string | number): string => `${typeof id}:${id}`;
  let inputEnded = false;

  // What the transport reads.
  const input = new PassThrough();
  const releaseEnd = (): void => {
    if (inputEnded && unanswered.size === 0 && !input.writableEnded) input.end();
  };

  // Count the requests, in order and before the transport can see them.
  const seen = new ReadBuffer();
  const onData = (chunk: Buffer | string): void => {
    try {
      seen.append(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      for (;;) {
        let message: JSONRPCMessage | null;
        try {
          message = seen.readMessage();
        } catch {
          continue; // a line the transport rejects too; it dispatches nothing for it
        }
        if (message === null) break;
        // A listen, and an Events stream (events.ts), are the requests whose result comes only when the
        // stream ends (on stdio the package keeps a listen open even with nothing to deliver): waiting for
        // either would hold the end of input forever. A listen's acknowledgement and a stream's first frame
        // go out at once, which is all a client waits for. A stream ends with the connection: closing the
        // server aborts every request it still serves, and the stream ends on that signal (events.ts).
        if (isJSONRPCRequest(message) && !HELD_OPEN.has(message.method)) {
          const k = idKey(message.id);
          unanswered.set(k, (unanswered.get(k) ?? 0) + 1);
        }
      }
    } catch {
      seen.clear(); // over the transport's own buffer bound: it closes itself, nothing more to count
    }
    if (!input.write(chunk)) {
      source.pause();
      input.once("drain", () => source.resume());
    }
  };
  const onEnd = (): void => {
    inputEnded = true;
    releaseEnd();
  };

  // What the transport writes: each message line goes to the real stdout, then its answer is counted.
  const output = new Writable({
    write(chunk: Buffer, _encoding, done): void {
      sink.write(chunk, (err?: Error | null) => {
        if (!err) {
          for (const line of chunk.toString("utf8").split("\n")) {
            if (line.trim() === "") continue;
            try {
              const message = JSON.parse(line) as JSONRPCMessage;
              if (isJSONRPCResponse(message) && message.id != null) {
                const k = idKey(message.id);
                const left = (unanswered.get(k) ?? 0) - 1;
                if (left > 0) unanswered.set(k, left);
                else unanswered.delete(k);
              }
            } catch {
              // not ours to judge: the transport wrote it
            }
          }
          releaseEnd();
        }
        done(err ?? undefined);
      });
    },
  });
  // The transport listens for errors on what it writes to; the real stdout's errors (a closed pipe)
  // reach it through `output`, and never go unhandled on the process's own stdout.
  const onSinkError = (err: Error): void => {
    output.destroy(err);
  };
  sink.on("error", onSinkError);

  const transport = new StdioServerTransport(input, output);
  // serveStdio REPLACES the close hook of the transport it is given (it does not chain it), so it is
  // given a thin wire that forwards everything to the real transport and keeps the close hook here.
  let entryOnClose: (() => void) | undefined;
  let markClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  transport.onclose = () => {
    // Stop reading the real input, as the transport stops reading its own.
    source.off("data", onData);
    source.off("end", onEnd);
    source.off("close", onEnd);
    sink.off("error", onSinkError);
    if (source.listenerCount("data") === 0) source.pause();
    entryOnClose?.();
    markClosed();
  };
  const wire: Transport = {
    start: () => transport.start(),
    send: (message) => transport.send(message),
    close: () => transport.close(),
    get onclose() {
      return entryOnClose;
    },
    set onclose(handler) {
      entryOnClose = handler;
    },
    get onerror() {
      return transport.onerror;
    },
    set onerror(handler) {
      transport.onerror = handler;
    },
    get onmessage() {
      return transport.onmessage;
    },
    set onmessage(handler) {
      transport.onmessage = handler;
    },
  };
  const handle = serveStdio(({ era }) => buildServer({ resolveCtx: () => resolveLocal(), audit, era }), {
    legacy: "serve",
    transport: wire,
  });
  source.on("data", onData);
  source.on("end", onEnd);
  source.on("close", onEnd);
  if (source.readableEnded || source.destroyed) onEnd();
  return { close: () => handle.close(), closed };
}
