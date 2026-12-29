// Tests for the folder route (src/app/api/folder/route.ts).
// The acting user for GET/POST/PATCH/DELETE must come from the identity
// established by the verified session token (the nexus_token cookie), not
// from a client-supplied x-user-id header: a caller must not be able to
// read, create, rename or delete folders in another user's account by
// changing that header, and a supplied parent_id must belong to the same
// user.
//
// Loaded the same way as the billing route tests: Node's built-in type
// stripping with tests/api-keys-hook.mjs, which maps 'next/server' to the
// real module, stubs 'pg' (recording queries), resolves '@/...' aliases,
// and replaces '@/lib/auth/middleware' with a stand-in whose requireAuth
// does NOT stamp the session identity onto request.headers. That isolates
// the route's own contract: it must read the session itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../tests/api-keys-hook.mjs', import.meta.url);

// The auth module resolves NEXUS_SECRET_KEY at import time and fails closed.
const SECRET = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
process.env.NEXUS_SECRET_KEY = SECRET;

const routeUrl = pathToFileURL(path.join(here, 'route.ts')).href;
const authUrl = pathToFileURL(
  path.join(here, '..', '..', '..', 'lib', 'auth', 'index.ts')
).href;

// Each import uses a distinct query string so the module is evaluated fresh.
let importCounter = 0;
function loadRoute(): Promise<{
  GET: (request: unknown) => Promise<Response>;
  POST: (request: unknown) => Promise<Response>;
  PATCH: (request: unknown) => Promise<Response>;
  DELETE: (request: unknown) => Promise<Response>;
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
      init?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      }
    ) => unknown;
  };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.cookie = `nexus_token=${token}`;
  if (headerUserId) headers['x-user-id'] = headerUserId;
  return new NextRequest(options.url || 'http://localhost/api/folder', {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

test('GET lists the session user\'s folders, ignoring the x-user-id header', async () => {
  useFakeDb(() => ({
    rows: [{ id: 'f-1', user_id: 'session-user', name: 'Mine' }],
  }));
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest('GET', token, 'attacker-user')
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    folders: Array<{ user_id: string }>;
  };
  assert.equal(body.folders.length, 1);

  const queries = recordedQueries();
  assert.equal(queries.length, 1);
  assert.ok(
    queries[0].params.includes('session-user'),
    'the session user id should scope the folder list'
  );
  assert.ok(
    !queries[0].params.includes('attacker-user'),
    'the client-supplied x-user-id header must be ignored'
  );
});

test('POST creates the folder under the session user, not the header user', async () => {
  useFakeDb((text) => {
    if (text.includes('ORDER BY sort_order DESC')) return { rows: [] };
    if (text.includes('INSERT INTO folders')) {
      return { rows: [{ id: 'f-new', user_id: 'session-user', name: 'New' }] };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest('POST', token, 'victim-user', {
      body: { name: 'New' },
    })
  );
  assert.equal(response.status, 200);

  const queries = recordedQueries();
  const insert = queries.find((q) => q.text.includes('INSERT INTO folders'));
  assert.ok(insert, 'an INSERT should have run');
  assert.equal(
    insert!.params[0],
    'session-user',
    'the folder owner must be the session user'
  );
  for (const q of queries) {
    assert.ok(
      !q.params.includes('victim-user'),
      'the header user id must not reach the database'
    );
  }
});

test('POST rejects a parent_id owned by another user', async () => {
  useFakeDb((text) => {
    if (text.includes('SELECT user_id FROM folders WHERE id')) {
      return { rows: [{ user_id: 'someone-else' }] };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest('POST', token, 'session-user', {
      body: { name: 'Sub', parent_id: 'parent-of-other-user' },
    })
  );
  assert.equal(response.status, 404);
  const queries = recordedQueries();
  assert.ok(
    !queries.some((q) => q.text.includes('INSERT INTO folders')),
    'no folder should be inserted under a foreign parent'
  );
});

test('POST accepts a parent_id owned by the session user', async () => {
  useFakeDb((text) => {
    if (text.includes('SELECT user_id FROM folders WHERE id')) {
      return { rows: [{ user_id: 'session-user' }] };
    }
    if (text.includes('ORDER BY sort_order DESC')) return { rows: [] };
    if (text.includes('INSERT INTO folders')) {
      return { rows: [{ id: 'f-sub', user_id: 'session-user', name: 'Sub' }] };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest('POST', token, null, {
      body: { name: 'Sub', parent_id: 'own-parent' },
    })
  );
  assert.equal(response.status, 200);
});

test('PATCH cannot rename another user\'s folder via a spoofed header', async () => {
  useFakeDb((text) => {
    if (text.includes('SELECT user_id FROM folders WHERE id')) {
      return { rows: [{ user_id: 'owner-user' }] };
    }
    return { rows: [] };
  });
  const token = await makeToken('attacker-user');
  const { PATCH } = await loadRoute();
  const response = await PATCH(
    await makeRequest('PATCH', token, 'owner-user', {
      body: { id: 'f-1', name: 'Hijacked', icon: '📁', color: '#fff', sort_order: 1 },
    })
  );
  assert.equal(response.status, 404);
  const queries = recordedQueries();
  assert.ok(
    !queries.some((q) => q.text.includes('UPDATE folders')),
    'no UPDATE should run for a folder owned by someone else'
  );
});

test('PATCH renames the session user\'s own folder', async () => {
  useFakeDb((text) => {
    if (text.includes('SELECT user_id FROM folders WHERE id')) {
      return { rows: [{ user_id: 'session-user' }] };
    }
    if (text.includes('UPDATE folders')) {
      return { rows: [{ id: 'f-1', name: 'Renamed' }] };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { PATCH } = await loadRoute();
  const response = await PATCH(
    await makeRequest('PATCH', token, 'someone-else', {
      body: { id: 'f-1', name: 'Renamed', icon: '📁', color: '#fff', sort_order: 1 },
    })
  );
  assert.equal(response.status, 200);
});

test('DELETE cannot delete another user\'s folder via a spoofed header', async () => {
  useFakeDb((text) => {
    if (text.includes('SELECT user_id FROM folders WHERE id')) {
      return { rows: [{ user_id: 'owner-user' }] };
    }
    return { rows: [] };
  });
  const token = await makeToken('attacker-user');
  const { DELETE } = await loadRoute();
  const response = await DELETE(
    await makeRequest('DELETE', token, 'owner-user', {
      url: 'http://localhost/api/folder?id=f-1',
    })
  );
  assert.equal(response.status, 404);
  const queries = recordedQueries();
  assert.ok(
    !queries.some((q) => q.text.includes('DELETE FROM folders')),
    'no DELETE should run for a folder owned by someone else'
  );
});

test('DELETE removes the session user\'s own folder', async () => {
  useFakeDb((text) => {
    if (text.includes('SELECT user_id FROM folders WHERE id')) {
      return { rows: [{ user_id: 'session-user' }] };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { DELETE } = await loadRoute();
  const response = await DELETE(
    await makeRequest('DELETE', token, 'someone-else', {
      url: 'http://localhost/api/folder?id=f-1',
    })
  );
  assert.equal(response.status, 200);
});

test('rejects when there is no session cookie, even with an x-user-id header', async () => {
  useFakeDb(() => ({ rows: [] }));
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest('GET', null, 'attacker-user')
  );
  assert.equal(response.status, 401);
  assert.equal(recordedQueries().length, 0, 'no query should run without a session');
});
