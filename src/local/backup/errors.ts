// The one error class of backup and restore that means "refused, and nothing changed". The command line
// shows its message as it is and exits 2 (the frozen surface: a refusal made before anything changed). It
// carries `code: 2`, the shape of the command line's own refusal (LocalRefusal), so that one check of the
// code serves both. Every other error is a failure of the machine or the database (exit 1), not a refusal.
//
// A message never carries key bytes, a secret, a connection string or a password. Names that come from
// an archive are passed through `printable` first: a backup file can come from anywhere, and its names
// must not write control characters to the person's terminal.

export class BackupRefused extends Error {
  override name = "BackupRefused";
  /** The command's exit code for this error: refused before anything changed. */
  readonly code = 2;
}

/** At most 80 characters of printable ASCII; anything else becomes "?". For names read from an archive. */
export function printable(s: string): string {
  const clean = s.replace(/[^\x20-\x7e]/g, "?");
  return clean.length > 80 ? `${clean.slice(0, 77)}...` : clean;
}
