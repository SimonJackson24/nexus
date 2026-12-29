// Tests for the change-password route (src/app/api/auth/change-password/route.ts).
// The account whose password is changed must come from the identity
// established by the verified session token (the nexus_token cookie), not
// from a client-supplied x-user-id header: a caller must not be able to
// point the request at another user's account by changing that header.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/change-password-hook.mjs maps 'next/server' to the real
// module, stubs 'bcrypt' and 'pg' (the pg stub records queries so the tests
// can assert which user id reached the database), and resolves the '@/...'
// path aliases used by the route.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../../tests/change-password-hook.mjs', import.meta.url);

// The auth module resolves NEXUS_SECRET_KEY at import time and fails closed.
const SECRET = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
process.env.NEXUS_SECRET_KEY = SECRET;

const routeUrl = pathToFileURL(path.join(here, 'route.ts')).href;
const authUrl = pathToFileURL(
  path.join(here, '..', '..', '..', '..', 'lib', 'auth', 'index.ts')
).href;

// Each import uses a distinct query string so the module is evaluated fresh.
let importCounter = 0;
function loadRoute(): Promise<{
  POST: (request: unknown) => Promise<Response>;
}> {
  importCounter += 1;
  return import(`${routeUrl}?case=${importCounter}`);
}

async function makeToken(userId: string): Promise<string> {
  const auth = (await import(authUrl)) as {
    createToken: (payload: {
      userId: string;
      email: string;
      isAdmin: boolean;
    }) => Promise<string>;
  };
  return auth.createToken({
    userId,
    email: `${userId}@example.com`,
    isAdmin: false,
  });
}

// Answer the database queries changePassword makes. The bcrypt stub in the
// hook treats the hash as the plain password, so 'currentpass' is the
// current password of the stored user.
function useFakeDb(): void {
  (globalThis as Record<string, unknown>).__pgQueries = [];
  (
    globalThis as Record<string, unknown>
  ).__pgResponder = (text: string) => {
    if (text.includes('SELECT password_hash')) {
      return { rows: [{ password_hash: 'currentpass' }] };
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

async function postRequest(
  token: string | null,
  headerUserId: string | null
): Promise<unknown> {
  const { NextRequest } = (await import('next/server.js')) as {
    NextRequest: new (
      input: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string }
    ) => unknown;
  };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.cookie = `nexus_token=${token}`;
  if (headerUserId) headers['x-user-id'] = headerUserId;
  return new NextRequest('http://localhost/api/auth/change-password', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      current_password: 'currentpass',
      new_password: 'newpassword123',
    }),
  });
}

test('changes the password of the session user, ignoring the x-user-id header', async () => {
  useFakeDb();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(token, 'attacker-user'));
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean };
  assert.equal(body.success, true);

  const queries = recordedQueries();
  assert.ok(queries.length >= 2, 'expected SELECT and UPDATE queries');
  const allParams = queries.flatMap((q) => q.params ?? []);
  assert.ok(
    allParams.includes('session-user'),
    'the session user id should be used for the password change'
  );
  assert.ok(
    !allParams.includes('attacker-user'),
    'the client-supplied x-user-id header must be ignored'
  );
});

test('rejects when there is no session cookie, even with an x-user-id header', async () => {
  useFakeDb();
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(null, 'attacker-user'));
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);
});

test('rejects a forged or malformed token even with an x-user-id header', async () => {
  useFakeDb();
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest('not.a.signed.jwt', 'attacker-user')
  );
  assert.equal(response.status, 401);
});
