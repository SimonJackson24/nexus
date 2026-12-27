// Tests for auth module initialization (src/lib/auth/index.ts).
// The module resolves NEXUS_SECRET_KEY at import time via resolveSecretKey()
// and must fail closed when the variable is missing or unsafe — there is no
// hardcoded fallback secret.
//
// The source is TypeScript, so we load it with Node's built-in type
// stripping. tests/auth-module-hook.mjs stubs 'bcrypt' and 'next/headers'
// (neither can load in plain Node) and resolves the module's extensionless
// relative imports to their .ts files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../tests/auth-module-hook.mjs', import.meta.url);

const authModuleUrl = pathToFileURL(path.join(here, 'index.ts')).href;

// Each import uses a distinct query string so the module is evaluated fresh;
// the ESM cache would otherwise reuse the first instance.
let importCounter = 0;
function importAuth(): Promise<Record<string, unknown>> {
  importCounter += 1;
  return import(`${authModuleUrl}?case=${importCounter}`);
}

// Run `fn` with NEXUS_SECRET_KEY set to `value` (undefined = unset),
// restoring whatever was there before.
function withEnv(value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const saved = process.env.NEXUS_SECRET_KEY;
  if (value === undefined) {
    delete process.env.NEXUS_SECRET_KEY;
  } else {
    process.env.NEXUS_SECRET_KEY = value;
  }
  return fn().finally(() => {
    if (saved === undefined) {
      delete process.env.NEXUS_SECRET_KEY;
    } else {
      process.env.NEXUS_SECRET_KEY = saved;
    }
  });
}

test('auth initialization throws when NEXUS_SECRET_KEY is absent', async () => {
  await withEnv(undefined, async () => {
    await assert.rejects(importAuth(), /NEXUS_SECRET_KEY/);
  });
});

test('auth initialization throws when NEXUS_SECRET_KEY is too short', async () => {
  await withEnv('short-secret', async () => {
    await assert.rejects(importAuth(), /NEXUS_SECRET_KEY/);
  });
});

test('auth initialization succeeds when NEXUS_SECRET_KEY is set', async () => {
  const valid = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
  await withEnv(valid, async () => {
    const mod = await importAuth();
    assert.equal(typeof mod.createToken, 'function');
    assert.equal(typeof mod.verifyToken, 'function');
    assert.equal(typeof mod.loginUser, 'function');
  });
});
