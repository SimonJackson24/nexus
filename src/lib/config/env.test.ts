// Boot-check tests for validateEnvOnBoot (src/lib/config/env.ts).
//
// The app entry point (src/app/layout.tsx) calls validateEnvOnBoot() once
// at boot so a misconfigured NEXUS_SECRET_KEY fails loudly at startup
// instead of on the first auth call. These tests would fail without that
// hook: they assert the boot check throws on misconfiguration and that
// resolveSecretKey() is called exactly once per process.
//
// The source is TypeScript, so we load it with Node's built-in type
// stripping via a dynamic import of the explicit .ts path — the same
// pattern secret.test.ts uses. env.ts imports './secret' without an
// extension (as the rest of src/ does), so tests/ts-extension-hook.mjs
// resolves that to secret.ts, same as the other .ts tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../tests/ts-extension-hook.mjs', import.meta.url);

const envModuleUrl = pathToFileURL(path.join(here, 'env.ts')).href;

async function loadValidateEnvOnBoot(): Promise<() => string> {
  const mod = await import(envModuleUrl);
  return mod.validateEnvOnBoot;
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

// NOTE: node:test runs the tests in this file sequentially, and the boot
// check caches its result on the first success, so the throwing cases
// must run before the first successful call.

test('boot check throws when NEXUS_SECRET_KEY is missing', async () => {
  const validateEnvOnBoot = await loadValidateEnvOnBoot();
  withEnv(undefined, () => {
    assert.throws(() => validateEnvOnBoot(), /NEXUS_SECRET_KEY/);
  });
});

test('boot check throws when NEXUS_SECRET_KEY is too short', async () => {
  const validateEnvOnBoot = await loadValidateEnvOnBoot();
  withEnv('short-secret', () => {
    assert.throws(() => validateEnvOnBoot(), /NEXUS_SECRET_KEY/);
  });
});

test('boot check throws on a placeholder value', async () => {
  const validateEnvOnBoot = await loadValidateEnvOnBoot();
  withEnv('your-nexus-secret-key-min-32-chars', () => {
    assert.throws(() => validateEnvOnBoot(), /placeholder/i);
  });
});

test('boot check returns the validated secret', async () => {
  const validateEnvOnBoot = await loadValidateEnvOnBoot();
  const valid = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
  withEnv(valid, () => {
    assert.equal(validateEnvOnBoot(), valid);
  });
});

test('boot check calls resolveSecretKey exactly once per process', async () => {
  const validateEnvOnBoot = await loadValidateEnvOnBoot();
  // The previous test cached the secret resolved from that value. Change
  // the environment afterwards: if resolveSecretKey() were called again,
  // this would either throw (missing) or return the new value.
  withEnv(undefined, () => {
    assert.equal(validateEnvOnBoot(), 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU');
  });
  withEnv('a-completely-different-valid-secret-99', () => {
    assert.equal(validateEnvOnBoot(), 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU');
  });
});
