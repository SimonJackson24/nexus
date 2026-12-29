// Boot-time environment validation.
//
// The app entry point (src/app/layout.tsx) calls validateEnvOnBoot() once
// when the server module graph loads, so a misconfigured NEXUS_SECRET_KEY
// fails loudly at boot instead of surfacing on the first auth call. The
// validation itself lives in the shared secret resolver (secret.ts), which
// fails closed: missing, blank, too-short, repeated-character, or
// placeholder values are all rejected. There is deliberately no fallback
// value here — a hardcoded secret is public (it ships in the source).

import { resolveSecretKey } from './secret';

// The validated secret, resolved exactly once per process.
let cachedSecret: string | undefined;

/**
 * Validate the environment at boot.
 *
 * Calls resolveSecretKey() once and caches the result; later calls return
 * the cached value without re-reading the environment.
 *
 * @returns the validated NEXUS_SECRET_KEY value.
 * @throws Error naming NEXUS_SECRET_KEY when it is missing, blank, too
 *   short, a single repeated character, or an obvious placeholder.
 */
export function validateEnvOnBoot(): string {
  if (cachedSecret === undefined) {
    cachedSecret = resolveSecretKey();
  }
  return cachedSecret;
}
