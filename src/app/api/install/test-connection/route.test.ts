// Tests for the install test-connection route
// (src/app/api/install/test-connection/route.ts).
//
// The route makes the server dial an address, so it must not be open to
// anyone: while the install is incomplete (no config file, or a config file
// but no admin yet) it is the one-time install step and may run
// anonymously, but once an admin exists an anonymous caller must be
// rejected and only a caller with a verified admin session may use it.
//
// The route must also not dial an address the caller chose: the target is
// the server-side configured database host and port, so a caller cannot use
// it to reach an arbitrary internal host and port.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/install-create-admin-hook.mjs maps 'next/server' to the
// real module, stubs 'pg' (recording every query and every Pool config) and
// 'bcrypt', and resolves the '@/...' aliases.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../../tests/install-create-admin-hook.mjs', import.meta.url);

// The auth module resolves NEXUS_SECRET_KEY at import time and fails closed.
const SECRET = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
process.env.NEXUS_SECRET_KEY = SECRET;

const routeUrl = pathToFileURL(path.join(here, 'route.ts')).href;
const authUrl = pathToFileURL(
  path.join(here, '..', '..', '..', '..', 'lib', 'auth', 'index.ts')
).href;

let importCounter = 0;
function loadRoute(): Promise<{
  POST: (request: unknown) => Promise<Response>;
}> {
  importCounter += 1;
  return import(`${routeUrl}?case=${importCounter}`);
}

async function makeToken(isAdmin: boolean): Promise<string> {
  const auth = (await import(authUrl)) as {
    createToken: (payload: {
      userId: string;
      email: string;
      isAdmin: boolean;
    }) => Promise<string>;
  };
  return auth.createToken({
    userId: isAdmin ? 'admin-user' : 'plain-user',
    email: `${isAdmin ? 'admin' : 'plain'}@example.com`,
    isAdmin,
  });
}

// Answer the queries the route makes. `adminExists` decides what the
// is_admin existence check returns.
function useFakeDb(adminExists: boolean): void {
  (globalThis as Record<string, unknown>).__pgQueries = [];
  (globalThis as Record<string, unknown>).__pgPoolConfigs = [];
  (
    globalThis as Record<string, unknown>
  ).__pgResponder = (text: string) => {
    if (text.includes('is_admin = TRUE')) {
      return { rows: adminExists ? [{ id: 'existing-admin' }] : [] };
    }
    return { rows: [{ '?column?': 1 }] };
  };
}

// Every Pool the route constructed, in order.
function poolConfigs(): Array<Record<string, unknown>> {
  return (
    (globalThis as Record<string, unknown>).__pgPoolConfigs as Array<
      Record<string, unknown>
    >
  );
}

// Put the process in a fresh install directory. The route reads the
// configuration from process.cwd()/.env, so chdir isolates every test.
// `existingEnv` is the content of a pre-existing .env file, or null for a
// first run with no configuration at all.
function freshInstallDir(existingEnv: string | null): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-test-connection-'));
  if (existingEnv !== null) {
    fs.writeFileSync(path.join(dir, '.env'), existingEnv, 'utf8');
  }
  delete process.env.NEXUS_CONFIG_PATH;
  process.chdir(dir);
  return dir;
}

const CONFIGURED_ENV = [
  'DATABASE_HOST=db.example.com',
  'DATABASE_PORT=6543',
  'DATABASE_NAME=nexus',
  'DATABASE_USER=nexus',
  'DATABASE_PASSWORD=secret',
  '',
].join('\n');

function connectionBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    host: 'db.example.com',
    port: 5432,
    database: 'nexus',
    user: 'nexus',
    password: 'secret',
    ...overrides,
  };
}

async function postRequest(
  token: string | null,
  body: Record<string, unknown>
): Promise<unknown> {
  const { NextRequest } = (await import('next/server.js')) as {
    NextRequest: new (
      input: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string }
    ) => unknown;
  };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.cookie = `nexus_token=${token}`;
  // A client-supplied header must not substitute for a session.
  headers['x-user-admin'] = 'true';
  return new NextRequest('http://localhost/api/install/test-connection', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

test('rejects an anonymous caller once an admin exists', async () => {
  freshInstallDir(CONFIGURED_ENV);
  useFakeDb(true);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(null, connectionBody({ host: 'internal.attacker.example' }))
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);

  // Only the install-state check connected: the caller's target was never
  // dialled.
  assert.equal(poolConfigs().length, 1);
});

test('rejects a forged token once an admin exists', async () => {
  freshInstallDir(CONFIGURED_ENV);
  useFakeDb(true);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest('not.a.signed.jwt', connectionBody())
  );
  assert.equal(response.status, 401);
});

test('rejects a signed-in non-admin once an admin exists', async () => {
  freshInstallDir(CONFIGURED_ENV);
  useFakeDb(true);
  const token = await makeToken(false);
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(token, connectionBody()));
  assert.equal(response.status, 403);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /admin access required/i);
});

test('dials the configured host and port, not the ones supplied', async () => {
  freshInstallDir(CONFIGURED_ENV);
  useFakeDb(true);
  const token = await makeToken(true);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(
      token,
      connectionBody({ host: 'internal.attacker.example', port: 9200 })
    )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean };
  assert.equal(body.success, true);

  // The first pool is the install-state check, the second is the test
  // connection: both must go to the configured address.
  const configs = poolConfigs();
  assert.equal(configs.length, 2);
  assert.equal(configs[1].host, 'db.example.com');
  assert.equal(configs[1].port, 6543);
});

test('allows an anonymous caller to finish a partial install (config but no admin)', async () => {
  freshInstallDir(CONFIGURED_ENV);
  useFakeDb(false);
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(null, connectionBody()));
  assert.equal(response.status, 200);
  assert.equal(poolConfigs().length, 2);
});

test('lets the install wizard test its own values on the first run', async () => {
  freshInstallDir(null);
  useFakeDb(false);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(null, connectionBody({ host: 'db.example.com', port: 5432 }))
  );
  assert.equal(response.status, 200);

  // With no configuration to read, the wizard's own values are the target.
  const configs = poolConfigs();
  assert.equal(configs.length, 1);
  assert.equal(configs[0].host, 'db.example.com');
  assert.equal(configs[0].port, 5432);
});

test('rejects a supplied host that is not a hostname on the first run', async () => {
  freshInstallDir(null);
  useFakeDb(false);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(
      null,
      connectionBody({ host: 'http://169.254.169.254/latest/meta-data' })
    )
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /database\.host/i);
  assert.equal(poolConfigs().length, 0);
});

test('rejects an out-of-range port on the first run', async () => {
  freshInstallDir(null);
  useFakeDb(false);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(null, connectionBody({ port: 99999 }))
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /database\.port/i);
  assert.equal(poolConfigs().length, 0);
});

test('still requires the database name and user', async () => {
  freshInstallDir(null);
  useFakeDb(false);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(null, { host: 'db.example.com', port: 5432 })
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /required/i);
});
