// Tests for the install create-admin route
// (src/app/api/install/create-admin/route.ts).
//
// The route inserts a user with is_admin = TRUE from a request-supplied
// email and password, so it must not be open to anyone: while no admin
// exists it is the one-time install step (the wizard has no session yet),
// but once an admin exists an anonymous caller must be rejected and only a
// caller with a verified admin session may add another.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/install-create-admin-hook.mjs maps 'next/server' to the
// real module, stubs 'pg' (recording every query, including the ones made on
// a transaction client) and 'bcrypt', and resolves the '@/...' aliases.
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
  fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-install-')),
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

// Answer the queries the route makes. `adminExists` decides what the
// is_admin existence check returns.
function useFakeDb(adminExists: boolean): void {
  (globalThis as Record<string, unknown>).__pgQueries = [];
  (
    globalThis as Record<string, unknown>
  ).__pgResponder = (text: string) => {
    if (text.includes('is_admin = TRUE')) {
      return { rows: adminExists ? [{ id: 'existing-admin' }] : [] };
    }
    if (text.includes('INSERT INTO users')) {
      return {
        rows: [
          {
            id: 'new-admin',
            email: 'admin@example.com',
            display_name: 'Admin',
            is_admin: true,
          },
        ],
      };
    }
    return { rows: [] };
  };
}

function recordedQueries(): Array<{ text: string; params: unknown[] }> {
  return (globalThis as Record<string, unknown>).__pgQueries as Array<{
    text: string;
    params: unknown[];
  }>;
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
  return new NextRequest('http://localhost/api/install/create-admin', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      email: 'Admin@Example.com',
      password: 'adminpassword123',
      displayName: 'Admin',
    }),
  });
}

test('creates the first admin while no admin exists (install wizard)', async () => {
  useFakeDb(false);
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(null));
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    success: boolean;
    admin: { email: string };
  };
  assert.equal(body.success, true);
  assert.equal(body.admin.email, 'admin@example.com');

  const inserts = recordedQueries().filter((q) =>
    q.text.includes('INSERT INTO users')
  );
  assert.equal(inserts.length, 1);
  assert.deepEqual(inserts[0].params?.slice(0, 2), [
    'admin@example.com',
    'adminpassword123',
  ]);
});

test('rejects an anonymous caller once an admin already exists', async () => {
  useFakeDb(true);
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(null));
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);

  const inserts = recordedQueries().filter((q) =>
    q.text.includes('INSERT INTO users')
  );
  assert.equal(inserts.length, 0, 'no admin may be inserted for an anonymous caller');
});

test('rejects a signed-in non-admin once an admin already exists', async () => {
  useFakeDb(true);
  const token = await makeToken(false);
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(token));
  assert.equal(response.status, 403);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /admin access required/i);

  const inserts = recordedQueries().filter((q) =>
    q.text.includes('INSERT INTO users')
  );
  assert.equal(inserts.length, 0);
});

test('rejects a forged token once an admin already exists', async () => {
  useFakeDb(true);
  const { POST } = await loadRoute();
  const response = await POST(await postRequest('not.a.signed.jwt'));
  assert.equal(response.status, 401);
});

test('lets a verified admin session add another admin', async () => {
  useFakeDb(true);
  const token = await makeToken(true);
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(token));
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean };
  assert.equal(body.success, true);
});

test('checks for an existing admin inside a transaction before inserting', async () => {
  useFakeDb(false);
  const { POST } = await loadRoute();
  await POST(await postRequest(null));

  const texts = recordedQueries().map((q) => q.text);
  const begin = texts.findIndex((t) => t.trim() === 'BEGIN');
  const check = texts.findIndex((t) => t.includes('is_admin = TRUE'));
  const insert = texts.findIndex((t) => t.includes('INSERT INTO users'));
  const commit = texts.findIndex((t) => t.trim() === 'COMMIT');

  assert.ok(begin >= 0, 'the check and insert should run in a transaction');
  assert.ok(begin < check && check < insert && insert < commit);
});
