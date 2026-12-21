// Test support: capture the "[pci-gateway] internal error …" lines that src/core/errors.ts writes to stderr
// (an internal error's detail goes to the log, never to a caller or a recorded row: small-debts item 3), and
// keep them off the test output. Every other stderr write passes through. Call stop() to restore.

export interface InternalLog {
  /** Everything captured so far, joined. */
  text(): string;
  /** The last line captured, or "". */
  last(): string;
  stop(): void;
}

export function captureInternalLog(): InternalLog {
  const lines: string[] = [];
  const real = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    const text = String(chunk);
    if (text.startsWith("[pci-gateway] internal error")) {
      lines.push(text);
      return true;
    }
    return (real as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  return {
    text: () => lines.join(""),
    last: () => lines[lines.length - 1] ?? "",
    stop: () => {
      process.stderr.write = real;
    },
  };
}
