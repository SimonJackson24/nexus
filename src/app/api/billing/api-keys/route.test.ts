// Tests for the api-keys route (src/app/api/billing/api-keys/route.ts).
// The acting user for GET/POST/DELETE/PATCH must come from the identity
// established by the verified session token (the nexus_token cookie), not
// from a client-supplied x-user-id header: a caller must not be able to
// list, create, delete or update keys on another user's account by changing
// that header.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/api-keys-hook.mjs maps 'next/server' to the real module,
// stubs 'pg' (recording queries so the tests can assert which user id
// reached the database), resolves the '@/...' path aliases, and replaces
// '@/lib/auth/middleware' with a stand-in whose requireAuth does NOT stamp
// the session identity onto request.headers. That isolates the route's own
// contract: it must read the session itself rather than rely on the header.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../../tests/api-keys-hook.mjs', import.meta.url);

// The auth module resolves NEXUS_SECRET_KEY at import time and fails closed.
const SECRET = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
process.env.NEXUS_SECRET_KEY = SECRET;
// encryptApiKey fails closed without an encryption key.
process.env.API_KEY_ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef';

const routeUrl = pathToFileURL(path.join(here, 'route.ts')).href;
const authUrl = pathToFileURL(
  path.join(here, '..', '..', '..', '..', 'lib', 'auth', 'index.ts')
).href;

// Each import uses a distinct query string so the module is evaluated fresh.
let importCounter = 0;
function loadRoute(): Promise<{
  GET: (request: unknown) => Promise<Response>;
  POST: (request: unknown) => Promise<Response>;
  DELETE: (request: unknown) => Promise<Response>;
  PATCH: (request: unknown) => Promise<Response>;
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

function useFakeDb(responder: (text: string) => { rows: unknown[] }): void {
  (globalThis as Record<string, unknown>).__pgQueries = [];
  (
    globalThis as Record<string, unknown>
  ).__pgResponder = (text: string) => responder(text);
}

function recordedQueries(): Array<{ text: string; params: unknown[] }> {
  return (globalThis as Record<string, unknown>).__pgQueries as Array<{
    text: string;
    params: unknown[];
  }>;
}

async function makeRequest(
  method: string,
  token: string | null,
  headerUserId: string | null,
  options: { url?: string; body?: unknown } = {}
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
  return new NextRequest(`http://localhost/api/billing/api-keys${options.url ?? ''}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

test('GET lists the session user\'s keys, ignoring the x-user-id header', async () => {
  useFakeDb(() => ({ rows: [] }));
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(await makeRequest('GET', token, 'attacker-user'));
  assert.equal(response.status, 200);

  const queries = recordedQueries();
  assert.equal(queries.length, 1, 'expected one SELECT query');
  assert.ok(
    queries[0].params.includes('session-user'),
    'the session user id should be used to list keys'
  );
  assert.ok(
    !queries[0].params.includes('attacker-user'),
    'the client-supplied x-user-id header must be ignored'
  );
});

test('POST attaches new keys to the session user, ignoring the x-user-id header', async () => {
  useFakeDb((text) => {
    if (text.includes('INSERT INTO user_api_keys')) {
      return {
        rows: [
          {
            id: 'key-1',
            provider: 'openai',
            key_name: null,
            is_active: true,
            rate_limit_per_minute: 60,
            created_at: '2024-01-01T00:00:00Z',
          },
        ],
      };
    }
    return { rows: [] };
  });
  // validateApiKey('openai', ...) makes a test request to the provider.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({}),
  })) as unknown as typeof fetch;
  try {
    const token = await makeToken('session-user');
    const { POST } = await loadRoute();
    const response = await POST(
      await makeRequest('POST', token, 'attacker-user', {
        body: { provider: 'openai', api_key: 'sk-test', key_name: 'mine' },
      })
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { success: boolean };
    assert.equal(body.success, true);

    const inserts = recordedQueries().filter((q) =>
      q.text.includes('INSERT INTO user_api_keys')
    );
    assert.equal(inserts.length, 1, 'expected one INSERT query');
    assert.ok(
      inserts[0].params.includes('session-user'),
      'the session user id should be used for the insert'
    );
    assert.ok(
      !inserts[0].params.includes('attacker-user'),
      'the client-supplied x-user-id header must be ignored'
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('DELETE removes the session user\'s own key even when the header names someone else', async () => {
  useFakeDb((text) => {
    if (text.includes('SELECT id, user_id FROM user_api_keys')) {
      return { rows: [{ id: 'key-1', user_id: 'session-user' }] };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { DELETE } = await loadRoute();
  const response = await DELETE(
    await makeRequest('DELETE', token, 'attacker-user', { url: '?id=key-1' })
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean };
  assert.equal(body.success, true);

  const deletes = recordedQueries().filter((q) =>
    q.text.includes('DELETE FROM user_api_keys')
  );
  assert.equal(deletes.length, 1, 'expected the key to be deleted');
});

test('DELETE refuses another user\'s key even when the header matches its owner', async () => {
  useFakeDb((text) => {
    if (text.includes('SELECT id, user_id FROM user_api_keys')) {
      return { rows: [{ id: 'key-1', user_id: 'victim-user' }] };
    }
    return { rows: [] };
  });
  const token = await makeToken('attacker-user');
  const { DELETE } = await loadRoute();
  const response = await DELETE(
    await makeRequest('DELETE', token, 'victim-user', { url: '?id=key-1' })
  );
  assert.equal(response.status, 403);

  const deletes = recordedQueries().filter((q) =>
    q.text.includes('DELETE FROM user_api_keys')
  );
  assert.equal(deletes.length, 0, 'the victim\'s key must not be deleted');
});

test('PATCH updates the session user\'s own key even when the header names someone else', async () => {
  useFakeDb((text) => {
    if (text.includes('SELECT id, user_id FROM user_api_keys')) {
      return { rows: [{ id: 'key-1', user_id: 'session-user' }] };
    }
    if (text.includes('UPDATE user_api_keys')) {
      return {
        rows: [
          {
            id: 'key-1',
            provider: 'openai',
            key_name: 'renamed',
            is_active: false,
            rate_limit_per_minute: 30,
            updated_at: '2024-01-02T00:00:00Z',
          },
        ],
      };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { PATCH } = await loadRoute();
  const response = await PATCH(
    await makeRequest('PATCH', token, 'attacker-user', {
      body: { key_id: 'key-1', is_active: false, key_name: 'renamed', rate_limit_per_minute: 30 },
    })
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean };
  assert.equal(body.success, true);

  const updates = recordedQueries().filter((q) =>
    q.text.includes('UPDATE user_api_keys')
  );
  assert.equal(updates.length, 1, 'expected the key to be updated');
});

test('PATCH refuses another user\'s key even when the header matches its owner', async () => {
  useFakeDb((text) => {
    if (text.includes('SELECT id, user_id FROM user_api_keys')) {
      return { rows: [{ id: 'key-1', user_id: 'victim-user' }] };
    }
    return { rows: [] };
  });
  const token = await makeToken('attacker-user');
  const { PATCH } = await loadRoute();
  const response = await PATCH(
    await makeRequest('PATCH', token, 'victim-user', {
      body: { key_id: 'key-1', is_active: false },
    })
  );
  assert.equal(response.status, 403);

  const updates = recordedQueries().filter((q) =>
    q.text.includes('UPDATE user_api_keys')
  );
  assert.equal(updates.length, 0, 'the victim\'s key must not be updated');
});

test('rejects when there is no session cookie, even with an x-user-id header', async () => {
  useFakeDb(() => ({ rows: [] }));
  const { GET } = await loadRoute();
  const response = await GET(await makeRequest('GET', null, 'attacker-user'));
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);
});

test('rejects a forged or malformed token even with an x-user-id header', async () => {
  useFakeDb(() => ({ rows: [] }));
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest('GET', 'not.a.signed.jwt', 'attacker-user')
  );
  assert.equal(response.status, 401);
});
