// Secret resolver for the NEXUS_SECRET_KEY environment variable.
//
// NEXUS_SECRET_KEY protects sensitive application data, so this module is
// the single place that reads it and it fails closed: a missing, blank,
// too-short, or obvious-placeholder value is rejected with a descriptive
// error instead of being used as a secret. There is deliberately no
// built-in fallback value — a hardcoded key is public (it ships in the
// source), so anything "protected" with it could be forged by anyone.

const ENV_VAR = 'NEXUS_SECRET_KEY';

// The documented minimum (see DEVELOPMENT.md: "min-32-chars").
const MIN_SECRET_LENGTH = 32;

// Values that appear in docs/templates as placeholders. If one of these is
// used in a real deployment the "secret" is public knowledge.
const PLACEHOLDER_PATTERNS: RegExp[] = [
  /^your[-_]/i,
  /(changeme|change[-_]me|replace[-_]?me|placeholder|dummy|example|sample|lorem|todo|fixme|not[-_]?real|fake|xxxx|test[-_]?key|secret[-_]?here)/i,
];

/**
 * Resolve and validate the NEXUS_SECRET_KEY environment variable.
 *
 * @returns the validated secret value (trimmed).
 * @throws Error naming NEXUS_SECRET_KEY when it is missing, blank,
 *   shorter than 32 characters, a single repeated character, or an
 *   obvious placeholder from the documentation.
 */
export function resolveSecretKey(): string {
  const raw = process.env[ENV_VAR];

  if (raw === undefined || raw.trim().length === 0) {
    throw new Error(
      `${ENV_VAR} environment variable is not set (or is blank); ` +
        `set it to a random value of at least ${MIN_SECRET_LENGTH} characters`
    );
  }

  const value = raw.trim();

  if (value.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `${ENV_VAR} is too short (${value.length} characters); ` +
        `it must be at least ${MIN_SECRET_LENGTH} characters`
    );
  }

  if (/^(.)\1+$/.test(value)) {
    throw new Error(
      `${ENV_VAR} is a single repeated character and is not a usable secret`
    );
  }

  if (PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(value))) {
    throw new Error(
      `${ENV_VAR} looks like a placeholder value from the documentation; ` +
        `set it to a real random secret of at least ${MIN_SECRET_LENGTH} characters`
    );
  }

  return value;
}
