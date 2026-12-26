// The one error class of backup and restore that means "refused, and nothing changed". The command line
// shows its message as it is and exits 2 (the frozen surface: a refusal made before anything changed). It
// carries `code: 2`, the shape of the command line's own refusal (LocalRefusal), so that one check of the
// code serves both. Every other error is a failure of the machine or the database (exit 1), not a refusal.
//
// A message never carries key bytes, a secret, a connection string or a password.
//
// THE ONE WAY OUT FOR TEXT FROM AN ARCHIVE. A backup file can come from anywhere, so every string that came
// out of one (a name, a version, a column type, a key label, a stored address) and every message Postgres
// raises while it loads one (it quotes row values) passes through `printable` before it reaches a message
// or a line the command prints. Nothing else may put such text in front of the person: control characters
// would write to their terminal, and a newline would forge a line of advice.

export class BackupRefused extends Error {
  override name = "BackupRefused";
  /** The command's exit code for this error: refused before anything changed. */
  readonly code = 2;
}

/** Printable ASCII only (anything else becomes "?"), at most `max` characters. For text from an archive. */
export function printable(s: string, max = 80): string {
  const clean = s.replace(/[^\x20-\x7e]/g, "?");
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}
