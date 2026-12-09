/**
 * The private key arrives with its newlines escaped, and some hosts escape the backslash again
 * (Coolify hands `\n` to the container as `\\n`). A PEM body is base64 and never contains a
 * backslash, so any run of backslashes before an `n` is a newline. Stray wrapping quotes go too.
 */
export function normalizePrivateKey(raw: string): string {
  return raw.trim().replace(/^(["'])([\s\S]*)\1$/, '$2').replace(/\\+n/g, '\n');
}
