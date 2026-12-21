import { PassThrough, Writable, type Readable } from "node:stream";
import { ReadBuffer, isJSONRPCRequest, isJSONRPCResponse, type JSONRPCMessage } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { resolveLocal } from "../auth/index.js";
import { audit } from "../audit/index.js";
import { buildServer } from "./server.js";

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
        if (isJSONRPCRequest(message)) {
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

  const server = buildServer({ resolveCtx: () => resolveLocal(), audit });
  const transport = new StdioServerTransport(input, output);
  const closed = new Promise<void>((resolve) => {
    // Set BEFORE connect: connect chains the hook it finds, so the server's own teardown still runs.
    transport.onclose = () => {
      // Stop reading the real input, as the transport stops reading its own.
      source.off("data", onData);
      source.off("end", onEnd);
      source.off("close", onEnd);
      sink.off("error", onSinkError);
      if (source.listenerCount("data") === 0) source.pause();
      resolve();
    };
  });
  await server.connect(transport);
  source.on("data", onData);
  source.on("end", onEnd);
  source.on("close", onEnd);
  if (source.readableEnded || source.destroyed) onEnd();
  return { close: () => server.close(), closed };
}
