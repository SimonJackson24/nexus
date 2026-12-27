// Unit tests for resolveSecretKey (src/lib/config/secret.ts).
// The source is TypeScript, so we load it with Node's built-in type
// stripping via a dynamic import of the explicit .ts path — the same
// pattern the tests/*.test.mjs files use.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const secretModuleUrl = pathToFileURL(path.join(here, 'secret.ts')).href;

async function loadResolveSecretKey(): Promise<() => string> {
  const mod = await import(secretModuleUrl);
  return mod.resolveSecretKey;
}

// Run `fn` with NEXUS_SECRET_KEY set to `value` (undefined = unset),
// restoring whatever was there before.
function withEnv(value: string | undefined, fn: () => void): void {
  const saved = process.env.NEXUS_SECRET_KEY;
  if (value === undefined) {
    delete process.env.NEXUS_SECRET_KEY;
  } else {
    process.env.NEXUS_SECRET_KEY = value;
  }
  try {
    fn();
  } finally {
    if (saved === undefined) {
      delete process.env.NEXUS_SECRET_KEY;
    } else {
      process.env.NEXUS_SECRET_KEY = saved;
    }
  }
}

test('resolveSecretKey throws when NEXUS_SECRET_KEY is missing', async () => {
  const resolveSecretKey = await loadResolveSecretKey();
  withEnv(undefined, () => {
    assert.throws(() => resolveSecretKey(), /NEXUS_SECRET_KEY/);
  });
});

test('resolveSecretKey throws when NEXUS_SECRET_KEY is blank', async () => {
  const resolveSecretKey = await loadResolveSecretKey();
  withEnv('', () => {
    assert.throws(() => resolveSecretKey(), /NEXUS_SECRET_KEY/);
  });
  withEnv('   \t ', () => {
    assert.throws(() => resolveSecretKey(), /NEXUS_SECRET_KEY/);
  });
});

test('resolveSecretKey throws when NEXUS_SECRET_KEY is too short', async () => {
  const resolveSecretKey = await loadResolveSecretKey();
  withEnv('short-secret', () => {
    assert.throws(() => resolveSecretKey(), /NEXUS_SECRET_KEY/);
    assert.throws(() => resolveSecretKey(), /too short/);
  });
  // 31 characters: one below the documented minimum of 32.
  withEnv('B'.repeat(31), () => {
    assert.throws(() => resolveSecretKey(), /too short/);
  });
});

test('resolveSecretKey throws on obvious placeholder values', async () => {
  const resolveSecretKey = await loadResolveSecretKey();
  // The exact placeholder from DEVELOPMENT.md (33 chars, so the length
  // check alone would not catch it).
  withEnv('your-nexus-secret-key-min-32-chars', () => {
    assert.throws(() => resolveSecretKey(), /NEXUS_SECRET_KEY/);
    assert.throws(() => resolveSecretKey(), /placeholder/i);
  });
  withEnv('changeme-changeme-changeme-123456', () => {
    assert.throws(() => resolveSecretKey(), /placeholder/i);
  });
  withEnv('a'.repeat(32), () => {
    assert.throws(() => resolveSecretKey(), /NEXUS_SECRET_KEY/);
  });
});

test('resolveSecretKey returns the value for a valid secret', async () => {
  const resolveSecretKey = await loadResolveSecretKey();
  const valid = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
  withEnv(valid, () => {
    assert.equal(resolveSecretKey(), valid);
  });
});

test('resolveSecretKey trims surrounding whitespace from a valid secret', async () => {
  const resolveSecretKey = await loadResolveSecretKey();
  const valid = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
  withEnv(`  ${valid}\n`, () => {
    assert.equal(resolveSecretKey(), valid);
  });
});
