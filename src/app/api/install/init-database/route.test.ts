// Tests for the install init-database route
// (src/app/api/install/init-database/route.ts).
//
// The route executes the full schema, so it must not be open to anyone and
// it must never dial a database address chosen by the caller: the
// connection target comes only from the server-side configuration file
// (NEXUS_CONFIG_PATH, the same source create-admin and save-config use),
// never from the request body. While the configured database is fresh (no
// users table yet) it is the one-time install step (the wizard has no
// session yet), but once an admin exists an anonymous caller must be
// rejected and only a caller with a verified admin session may re-run it.
//
// The earlier fix was rejected because a bare catch around the admin
// existence check treated every failure as "fresh database". These tests
// pin the corrected behaviour: only Postgres code 42P01 (undefined_table)
// counts as fresh; any other error fails closed.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/install-create-admin-hook.mjs maps 'next/server' to the
// real module, stubs 'pg' (recording every query and every Pool
// configuration) and 'bcrypt', and resolves the '@/...' aliases.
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

// The route reads its database settings from a config file.
const configPath = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-initdb-')),
  '.env'
);
fs.writeFileSync(
  configPath,
  [
    'DATABASE_HOST=db.example.com',
    'DATABASE_PORT=5432',
    'DATABASE_NAME=nexus',
    'DATABASE_USER=nexus',
    'DATABASE_PASSWORD=secret',
    '',
  ].join('\n'),
  'utf8'
);
process.env.NEXUS_CONFIG_PATH = configPath;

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

// Answer the queries the route makes. The admin existence check is keyed on
// its SQL text; every other query is a schema statement.
//
//   mode 'admin'      -> the check returns one row (an admin exists)
//   mode 'no-admin'   -> the check returns no rows (users table, no admin)
//   mode 'fresh'      -> the check throws Postgres 42P01 (no users table)
//   mode 'error:<c>'  -> the check throws an error with the given code
function useFakeDb(mode: string): void {
  (globalThis as Record<string, unknown>).__pgQueries = [];
  (
    globalThis as Record<string, unknown>
  ).__pgResponder = (text: string) => {
    if (text.includes('is_admin = TRUE')) {
      if (mode === 'admin') return { rows: [{ id: 'existing-admin' }] };
      if (mode === 'no-admin') return { rows: [] };
      if (mode === 'fresh') {
        const err = new Error('relation "users" does not exist');
        (err as { code?: string }).code = '42P01';
        throw err;
      }
      if (mode.startsWith('error:')) {
        const err = new Error('permission denied for table users');
        (err as { code?: string }).code = mode.slice('error:'.length);
        throw err;
      }
      throw new Error(`unexpected db mode: ${mode}`);
    }
    // Schema statement: succeed with no rows.
    return { rows: [] };
  };
}

function recordedQueries(): Array<{ text: string; params: unknown[] }> {
  return (globalThis as Record<string, unknown>).__pgQueries as Array<{
    text: string;
    params: unknown[];
  }>;
}

function schemaStatements(): Array<{ text: string; params: unknown[] }> {
  return recordedQueries().filter((q) => !q.text.includes('is_admin = TRUE'));
}

async function postRequest(token: string | null): Promise<unknown> {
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
  return new NextRequest('http://localhost/api/install/init-database', {
    method: 'POST',
    headers,
    // Attacker-chosen connection parameters: the route must ignore these
    // and dial only the server-side configured database.
    body: JSON.stringify({
      host: 'attacker-controlled.internal',
      port: 6500,
      database: 'victim',
      user: 'postgres',
      password: 'pwn',
    }),
  });
}

test('runs the schema anonymously on a fresh database (install wizard)', async () => {
  useFakeDb('fresh');
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(null));
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean };
  assert.equal(body.success, true);
  assert.ok(
    schemaStatements().length > 0,
    'the schema should have been executed'
  );
});

test('rejects an anonymous caller once an admin already exists', async () => {
  useFakeDb('admin');
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(null));
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);

  assert.equal(
    schemaStatements().length,
    0,
    'no schema statement may run for an anonymous caller'
  );
});

test('rejects a signed-in non-admin once an admin already exists', async () => {
  useFakeDb('admin');
  const token = await makeToken(false);
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(token));
  assert.equal(response.status, 403);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /admin access required/i);

  assert.equal(schemaStatements().length, 0);
});

test('rejects a forged token once an admin already exists', async () => {
  useFakeDb('admin');
  const { POST } = await loadRoute();
  const response = await POST(await postRequest('not.a.signed.jwt'));
  assert.equal(response.status, 401);
  assert.equal(schemaStatements().length, 0);
});

test('lets a verified admin session re-run the schema', async () => {
  useFakeDb('admin');
  const token = await makeToken(true);
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(token));
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean };
  assert.equal(body.success, true);
  assert.ok(schemaStatements().length > 0);
});

test('fails closed when the existence check fails for a reason other than a missing table', async () => {
  // A role without SELECT on users (42501) must not be read as "fresh".
  useFakeDb('error:42501');
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(null));
  assert.equal(response.status, 500);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /could not verify database state/i);

  assert.equal(
    schemaStatements().length,
    0,
    'the schema must not run when the database state cannot be verified'
  );
});

test('fails closed when the existence check fails with no error code (e.g. timeout)', async () => {
  useFakeDb('error:');
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(null));
  assert.equal(response.status, 500);
  assert.equal(schemaStatements().length, 0);
});

test('checks the database state before executing any schema statement', async () => {
  useFakeDb('admin');
  const token = await makeToken(true);
  const { POST } = await loadRoute();
  await POST(await postRequest(token));

  const texts = recordedQueries().map((q) => q.text);
  const check = texts.findIndex((t) => t.includes('is_admin = TRUE'));
  const firstSchema = texts.findIndex((t) => !t.includes('is_admin = TRUE'));
  assert.ok(check >= 0, 'the route must check for an existing admin');
  assert.ok(firstSchema >= 0);
  assert.ok(check < firstSchema, 'the check must run before the schema');
});

test('dials the server-side configured database, never the request-supplied address', async () => {
  useFakeDb('fresh');
  (globalThis as Record<string, unknown>).__pgPoolConfigs = [];
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(null));
  assert.equal(response.status, 200);

  const configs = (globalThis as Record<string, unknown>).__pgPoolConfigs as Array<
    Record<string, unknown>
  >;
  assert.ok(configs.length > 0, 'the route must open a pool');
  for (const config of configs) {
    assert.equal(config.host, 'db.example.com', 'host must come from the config file');
    assert.equal(config.port, 5432, 'port must come from the config file');
    assert.equal(config.database, 'nexus', 'database must come from the config file');
    assert.equal(config.user, 'nexus', 'user must come from the config file');
    assert.equal(config.password, 'secret', 'password must come from the config file');
  }
});

test('rejects when no server-side configuration file exists', async () => {
  useFakeDb('fresh');
  (globalThis as Record<string, unknown>).__pgPoolConfigs = [];
  const previous = process.env.NEXUS_CONFIG_PATH;
  process.env.NEXUS_CONFIG_PATH = path.join(os.tmpdir(), 'nexus-missing-config', '.env');
  try {
    const { POST } = await loadRoute();
    const response = await POST(await postRequest(null));
    assert.equal(response.status, 500);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /database not configured/i);
    assert.equal(
      ((globalThis as Record<string, unknown>).__pgPoolConfigs as unknown[]).length,
      0,
      'no pool may be opened without a configuration file'
    );
    assert.equal(schemaStatements().length, 0);
  } finally {
    process.env.NEXUS_CONFIG_PATH = previous;
  }
});
