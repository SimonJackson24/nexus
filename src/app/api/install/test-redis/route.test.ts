// Tests for the install test-redis route
// (src/app/api/install/test-redis/route.ts).
//
// The route makes the server dial an address, so it must not be open to
// anyone: while the install is incomplete (no config file, or a config file
// but no admin yet) it is the one-time install step, but the anonymous path
// is gated behind the one-time install token generated at startup
// (src/lib/install-token.ts) — an anonymous caller without a valid token
// must be rejected and never have a socket opened. Once an admin exists an
// anonymous caller must be rejected and only a caller with a verified admin
// session may use it.
//
// The route must also not dial an address the caller chose: the target is
// the server-side configured redis host and port, so a caller cannot use
// it to reach an arbitrary internal host and port.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/install-test-redis-hook.mjs maps 'next/server' to the
// real module, stubs 'pg' (recording every query and every Pool config) and
// 'net' (recording every Socket and every connect(port, host) call), and
// resolves the '@/...' aliases.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../../tests/install-test-redis-hook.mjs', import.meta.url);

// The auth module resolves NEXUS_SECRET_KEY at import time and fails closed.
const SECRET = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
process.env.NEXUS_SECRET_KEY = SECRET;

const routeUrl = pathToFileURL(path.join(here, 'route.ts')).href;
const authUrl = pathToFileURL(
  path.join(here, '..', '..', '..', '..', 'lib', 'auth', 'index.ts')
).href;
const installTokenUrl = pathToFileURL(
  path.join(here, '..', '..', '..', '..', 'lib', 'install-token.ts')
).href;

// The one-time install token generated at startup. The route module and this
// direct import share one module instance (the resolve hook maps
// '@/lib/install-token' to the same file), so the token the test presents is
// the token the route verifies.
async function getInstallToken(): Promise<string> {
  const mod = (await import(installTokenUrl)) as {
    getInstallToken: () => string;
  };
  return mod.getInstallToken();
}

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

// Every address the route dialled with the raw socket, in order.
function netConnects(): Array<{ port: number; host: string }> {
  return (
    (globalThis as Record<string, unknown>).__netConnects as Array<{
      port: number;
      host: string;
    }>
  );
}

// Put the process in a fresh install directory. The route reads the
// configuration from process.cwd()/.env, so chdir isolates every test.
// `existingEnv` is the content of a pre-existing .env file, or null for a
// first run with no configuration at all.
function freshInstallDir(existingEnv: string | null): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-test-redis-'));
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
  'REDIS_HOST=redis.example.com',
  'REDIS_PORT=6380',
  '',
].join('\n');

function redisBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    host: 'redis.example.com',
    port: 6379,
    ...overrides,
  };
}

async function postRequest(
  token: string | null,
  body: Record<string, unknown>,
  installToken?: string | null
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
  // The one-time install token for the anonymous install path.
  if (installToken) headers['x-install-token'] = installToken;
  return new NextRequest('http://localhost/api/install/test-redis', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

test('rejects an anonymous caller once an admin exists', async () => {
  freshInstallDir(CONFIGURED_ENV);
  useFakeDb(true);
  (globalThis as Record<string, unknown>).__netConnects = [];
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(null, redisBody({ host: 'internal.attacker.example', port: 9200 }))
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);

  // Only the install-state check connected: the caller's target was never
  // dialled.
  assert.equal(netConnects().length, 0);
});

test('rejects a forged token once an admin exists', async () => {
  freshInstallDir(CONFIGURED_ENV);
  useFakeDb(true);
  (globalThis as Record<string, unknown>).__netConnects = [];
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest('not.a.signed.jwt', redisBody())
  );
  assert.equal(response.status, 401);
  assert.equal(netConnects().length, 0);
});

test('rejects a signed-in non-admin once an admin exists', async () => {
  freshInstallDir(CONFIGURED_ENV);
  useFakeDb(true);
  (globalThis as Record<string, unknown>).__netConnects = [];
  const token = await makeToken(false);
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(token, redisBody()));
  assert.equal(response.status, 403);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /admin access required/i);
  assert.equal(netConnects().length, 0);
});

test('dials the configured host and port, not the ones supplied', async () => {
  freshInstallDir(CONFIGURED_ENV);
  useFakeDb(true);
  (globalThis as Record<string, unknown>).__netConnects = [];
  const token = await makeToken(true);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(
      token,
      redisBody({ host: 'internal.attacker.example', port: 9200 })
    )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean };
  assert.equal(body.success, true);

  // The socket must go to the configured address, not the caller's.
  const connects = netConnects();
  assert.equal(connects.length, 1);
  assert.equal(connects[0].host, 'redis.example.com');
  assert.equal(connects[0].port, 6380);
});

test('allows an anonymous caller with the install token to finish a partial install (config but no admin)', async () => {
  freshInstallDir(CONFIGURED_ENV);
  useFakeDb(false);
  (globalThis as Record<string, unknown>).__netConnects = [];
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(null, redisBody(), await getInstallToken())
  );
  assert.equal(response.status, 200);
  assert.equal(netConnects().length, 1);
});

test('lets the install wizard test its own values on the first run with the install token', async () => {
  freshInstallDir(null);
  useFakeDb(false);
  (globalThis as Record<string, unknown>).__netConnects = [];
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(
      null,
      redisBody({ host: 'redis.internal', port: 6379 }),
      await getInstallToken()
    )
  );
  assert.equal(response.status, 200);

  // With no configuration to read, the wizard's own values are the target.
  const connects = netConnects();
  assert.equal(connects.length, 1);
  assert.equal(connects[0].host, 'redis.internal');
  assert.equal(connects[0].port, 6379);
});

test('defaults to localhost:6379 on the first run when no values are supplied', async () => {
  freshInstallDir(null);
  useFakeDb(false);
  (globalThis as Record<string, unknown>).__netConnects = [];
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(null, {}, await getInstallToken())
  );
  assert.equal(response.status, 200);

  const connects = netConnects();
  assert.equal(connects.length, 1);
  assert.equal(connects[0].host, 'localhost');
  assert.equal(connects[0].port, 6379);
});

test('rejects a supplied host that is not a hostname on the first run', async () => {
  freshInstallDir(null);
  useFakeDb(false);
  (globalThis as Record<string, unknown>).__netConnects = [];
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(
      null,
      redisBody({ host: 'http://169.254.169.254/latest/meta-data' }),
      await getInstallToken()
    )
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /redis\.host/i);
  assert.equal(netConnects().length, 0);
});

test('rejects an out-of-range port on the first run', async () => {
  freshInstallDir(null);
  useFakeDb(false);
  (globalThis as Record<string, unknown>).__netConnects = [];
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(null, redisBody({ port: 99999 }), await getInstallToken())
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /redis\.port/i);
  assert.equal(netConnects().length, 0);
});

test('rejects an anonymous caller without an install token on the first run', async () => {
  freshInstallDir(null);
  useFakeDb(false);
  (globalThis as Record<string, unknown>).__netConnects = [];
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(
      null,
      redisBody({ host: 'internal.attacker.example', port: 9200 })
    )
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /install token/i);

  // The caller's target was never dialled.
  assert.equal(netConnects().length, 0);
});

test('rejects a wrong install token on the first run', async () => {
  freshInstallDir(null);
  useFakeDb(false);
  (globalThis as Record<string, unknown>).__netConnects = [];
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(
      null,
      redisBody({ host: 'internal.attacker.example', port: 9200 }),
      'not-the-install-token'
    )
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /install token/i);
  assert.equal(netConnects().length, 0);
});

test('rejects an anonymous caller without an install token when no admin exists yet', async () => {
  freshInstallDir(CONFIGURED_ENV);
  useFakeDb(false);
  (globalThis as Record<string, unknown>).__netConnects = [];
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(
      null,
      redisBody({ host: 'internal.attacker.example', port: 9200 })
    )
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /install token/i);
  assert.equal(netConnects().length, 0);
});

test('the install token is single-use for the anonymous path', async () => {
  freshInstallDir(null);
  useFakeDb(false);
  (globalThis as Record<string, unknown>).__netConnects = [];
  const { POST } = await loadRoute();
  const installToken = await getInstallToken();

  // The first anonymous test with the token succeeds...
  const first = await POST(
    await postRequest(null, redisBody(), installToken)
  );
  assert.equal(first.status, 200);
  assert.equal(netConnects().length, 1);

  // ...and the token cannot authorise a second anonymous test.
  const second = await POST(
    await postRequest(
      null,
      redisBody({ host: 'internal.attacker.example', port: 9200 }),
      installToken
    )
  );
  assert.equal(second.status, 401);
  const body = (await second.json()) as { error: string };
  assert.match(body.error, /install token/i);
  assert.equal(netConnects().length, 1);
});
