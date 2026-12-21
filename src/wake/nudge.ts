// The sender's wake-up call, within one process: the matcher queued a wake-up, so the sender loop should
// look now rather than at the end of its back-off (src/wake/index.ts).

let listener: (() => void) | null = null;

export function nudgeSender(): void {
  listener?.();
}

export function onNudge(f: (() => void) | null): void {
  listener = f;
}
