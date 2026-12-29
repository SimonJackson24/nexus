// Grep-based guard: no hardcoded secret fallback may remain in src/.
//
// The original hole (fix 373) was a hardcoded fallback for the JWT secret,
// e.g. `process.env.NEXUS_SECRET_KEY || 'some-hardcoded-value'`. A
// hardcoded key is public (it ships in the source), so anything "protected"
// with it could be forged by anyone. The secret resolver
// (src/lib/config/secret.ts) fails closed instead, and this test fails if
// any file in src/ reintroduces a string-literal fallback for
// NEXUS_SECRET_KEY.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(here, '..', 'src');

// A read of NEXUS_SECRET_KEY followed by `||` or `??` and a string
// literal (single quote, double quote, or backtick) is a hardcoded
// fallback. A fallback to another environment variable (e.g.
// `|| process.env.DATABASE_HOST` in src/middleware.ts) is not a secret
// fallback and is deliberately not matched.
const HARDCODED_FALLBACK =
  /process\.env\.NEXUS_SECRET_KEY\s*(?:\|\||\?\?)\s*['"`]/;

function collectSourceFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

test('no hardcoded secret fallback for NEXUS_SECRET_KEY remains in src/', () => {
  const offenders = [];
  for (const file of collectSourceFiles(srcDir)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (HARDCODED_FALLBACK.test(line)) {
        offenders.push(`${path.relative(srcDir, file)}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(
    offenders,
    [],
    `Hardcoded NEXUS_SECRET_KEY fallback(s) found in src/:\n${offenders.join('\n')}`
  );
});

test('the guard actually matches a hardcoded fallback (self-check)', () => {
  // Without this, a broken regex would make the test above pass vacuously.
  assert.ok(
    HARDCODED_FALLBACK.test(
      `const s = process.env.NEXUS_SECRET_KEY || 'fallback-secret-value';`
    ),
    'expected the pattern to match a || string-literal fallback'
  );
  assert.ok(
    HARDCODED_FALLBACK.test(
      'const s = process.env.NEXUS_SECRET_KEY ?? `fallback-secret-value`;'
    ),
    'expected the pattern to match a ?? backtick fallback'
  );
  assert.ok(
    !HARDCODED_FALLBACK.test(
      'const s = process.env.NEXUS_SECRET_KEY || process.env.DATABASE_HOST;'
    ),
    'expected no match for a fallback to another env var'
  );
});
