// Tests for the message route (src/app/api/message/route.ts).
// The acting user for GET/POST/DELETE must come from the identity established
// by the verified session token (the nexus_token cookie), not from a
// client-supplied x-user-id header: a caller must not be able to read,
// write, or delete another user's messages by changing that header.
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
  query: string,
  body?: unknown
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
  const headers: Record<string, string> = {};
  if (token) headers.cookie = `nexus_token=${token}`;
  if (headerUserId) headers['x-user-id'] = headerUserId;
  return new NextRequest(`http://localhost/api/message${query}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('GET scopes messages by the session user even when the header names someone else', async () => {
  useFakeDb((text) => {
    if (text.includes('FROM chats')) return { rows: [{ id: 'chat-1' }] };
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest('GET', token, 'attacker-user', '?chat_id=chat-1')
  );
  assert.equal(response.status, 200);

  const ownershipQueries = recordedQueries().filter((q) =>
    q.text.includes('FROM chats WHERE id')
  );
  assert.equal(ownershipQueries.length, 1, 'expected the ownership check');
  assert.equal(
    ownershipQueries[0].params[1],
    'session-user',
    'the ownership check must use the session user id, not the header'
  );

  const messageQueries = recordedQueries().filter((q) =>
    q.text.includes('FROM messages')
  );
  assert.equal(messageQueries.length, 1, 'expected the message list query');
});

test('POST checks ownership with the session user even when the header names someone else', async () => {
  useFakeDb((text) => {
    if (text.includes('FROM chats')) return { rows: [{ id: 'chat-1' }] };
    return { rows: [{ id: 'msg-1', chat_id: 'chat-1' }] };
  });
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest('POST', token, 'attacker-user', '', {
      chat_id: 'chat-1',
      role: 'user',
      content: 'Hello',
    })
  );
  assert.equal(response.status, 200);

  const ownershipQueries = recordedQueries().filter((q) =>
    q.text.includes('FROM chats WHERE id')
  );
  assert.equal(ownershipQueries.length, 1, 'expected the ownership check');
  assert.equal(
    ownershipQueries[0].params[1],
    'session-user',
    'the ownership check must use the session user id, not the header'
  );
});

test('DELETE scopes deletion by the session user even when the header names someone else', async () => {
  useFakeDb((text) => {
    if (text.includes('SELECT m.id')) return { rows: [{ id: 'msg-1' }] };
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { DELETE } = await loadRoute();
  const response = await DELETE(
    await makeRequest('DELETE', token, 'attacker-user', '?id=msg-1')
  );
  assert.equal(response.status, 200);

  const ownershipQueries = recordedQueries().filter((q) =>
    q.text.includes('SELECT m.id')
  );
  assert.equal(ownershipQueries.length, 1, 'expected the ownership check');
  assert.equal(
    ownershipQueries[0].params[1],
    'session-user',
    'the ownership check must use the session user id, not the header'
  );
});

test('rejects when there is no session cookie, even with an x-user-id header', async () => {
  useFakeDb(() => ({ rows: [] }));
  const { GET, POST, DELETE } = await loadRoute();
  const getResponse = await GET(
    await makeRequest('GET', null, 'attacker-user', '?chat_id=chat-1')
  );
  assert.equal(getResponse.status, 401);
  const postResponse = await POST(
    await makeRequest('POST', null, 'attacker-user', '', {
      chat_id: 'chat-1',
      role: 'user',
      content: 'Hello',
    })
  );
  assert.equal(postResponse.status, 401);
  const deleteResponse = await DELETE(
    await makeRequest('DELETE', null, 'attacker-user', '?id=msg-1')
  );
  assert.equal(deleteResponse.status, 401);
});

test('rejects a forged or malformed token even with an x-user-id header', async () => {
  useFakeDb(() => ({ rows: [] }));
  const { GET, POST, DELETE } = await loadRoute();
  const getResponse = await GET(
    await makeRequest('GET', 'not.a.signed.jwt', 'attacker-user', '?chat_id=chat-1')
  );
  assert.equal(getResponse.status, 401);
  const postResponse = await POST(
    await makeRequest('POST', 'not.a.signed.jwt', 'attacker-user', '', {
      chat_id: 'chat-1',
      role: 'user',
      content: 'Hello',
    })
  );
  assert.equal(postResponse.status, 401);
  const deleteResponse = await DELETE(
    await makeRequest('DELETE', 'not.a.signed.jwt', 'attacker-user', '?id=msg-1')
  );
  assert.equal(deleteResponse.status, 401);
});
