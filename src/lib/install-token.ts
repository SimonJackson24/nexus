import crypto from 'crypto';

// One-time install token, generated at startup.
//
// The install endpoints (save-config in particular) write the application's
// configuration — database credentials, NEXUS_SECRET_KEY, the session-signing
// secret — and the install wizard has no session yet, so while the install is
// incomplete the anonymous path cannot be gated by a session. It is gated
// here instead: the server generates a high-entropy token at startup and the
// operator supplies it (it is printed once in the server log) to the install
// step. An attacker who can reach the endpoint but cannot read the server's
// startup log cannot present the token, so cannot overwrite the configuration
// or plant a NEXUS_SECRET_KEY of their choosing before an admin exists.
//
// The token is single-use: once it has authorised a successful anonymous
// write, the route marks it consumed and further anonymous writes are
// rejected. Once an admin exists the token is irrelevant — only a verified
// admin session may write the configuration.
const INSTALL_TOKEN = crypto.randomBytes(32).toString('hex');

// Printed once at startup so the operator can supply it to the install step.
// Only someone who can already read the server's logs could see it, and such
// a caller already controls the machine.
console.info(
  '[nexus] Install token (single use, required for the anonymous install step): ' +
    INSTALL_TOKEN
);

/**
 * The current install token. Exposed for the install wizard/tests only; the
 * route itself never returns it to a caller.
 */
export function getInstallToken(): string {
  return INSTALL_TOKEN;
}

/**
 * Verify a caller-supplied install token with a timing-safe comparison.
 * Returns false for anything that is not exactly the token.
 */
export function verifyInstallToken(candidate: unknown): boolean {
  if (typeof candidate !== 'string') {
    return false;
  }
  const supplied = Buffer.from(candidate, 'utf8');
  const expected = Buffer.from(INSTALL_TOKEN, 'utf8');
  if (supplied.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(supplied, expected);
}
