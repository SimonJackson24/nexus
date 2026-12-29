// Tests for the chat-by-id route (src/app/api/chat/[id]/route.ts).
// The acting user for GET/DELETE must come from the identity established by
// the verified session token (the nexus_token cookie), not from a
// client-supplied x-user-id header: a caller must not be able to read or
// delete another user's chat and its messages by changing that header.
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

const routeUrl = pathToFileURL(path.join(here, 'route.ts')).href;
const authUrl = pathToFileURL(
  path.join(here, '..', '..', '..', '..', 'lib', 'auth', 'index.ts')
).href;

// Each import uses a distinct query string so the module is evaluated fresh.
let importCounter = 0;
function loadRoute(): Promise<{
  GET: (
    request: unknown,
    context: { params: Promise<{ id: string }> }
  ) => Promise<Response>;
  DELETE: (
    request: unknown,
    context: { params: Promise<{ id: string }> }
  ) => Promise<Response>;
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
  headerUserId: string | null
): Promise<unknown> {
  const { NextRequest } = (await import('next/server.js')) as {
    NextRequest: new (
      input: string,
      init?: { method?: string; headers?: Record<string, string> }
    ) => unknown;
  };
  const headers: Record<string, string> = {};
  if (token) headers.cookie = `nexus_token=${token}`;
  if (headerUserId) headers['x-user-id'] = headerUserId;
  return new NextRequest('http://localhost/api/chat/chat-1', {
    method,
    headers,
  });
}

function chatContext(id = 'chat-1'): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

// Answer the chat lookup with a chat owned by the given user.
function chatOwnedBy(owner: string): (text: string) => { rows: unknown[] } {
  return (text) => {
    if (text.includes('FROM chats c') || text.includes('FROM chats WHERE')) {
      return { rows: [{ id: 'chat-1', user_id: owner, agent_id: null }] };
    }
    if (text.includes('FROM messages')) {
      return { rows: [] };
    }
    return { rows: [] };
  };
}

test('GET returns the session user\'s chat even when the header names someone else', async () => {
  useFakeDb(chatOwnedBy('session-user'));
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest('GET', token, 'attacker-user'),
    chatContext()
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { chat: { id: string } };
  assert.equal(body.chat.id, 'chat-1');
});

test('GET refuses another user\'s chat even when the header matches its owner', async () => {
  useFakeDb(chatOwnedBy('victim-user'));
  const token = await makeToken('attacker-user');
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest('GET', token, 'victim-user'),
    chatContext()
  );
  assert.equal(response.status, 403);

  const messageQueries = recordedQueries().filter((q) =>
    q.text.includes('FROM messages')
  );
  assert.equal(
    messageQueries.length,
    0,
    'the victim\'s messages must not be read'
  );
});

test('DELETE removes the session user\'s own chat even when the header names someone else', async () => {
  useFakeDb(chatOwnedBy('session-user'));
  const token = await makeToken('session-user');
  const { DELETE } = await loadRoute();
  const response = await DELETE(
    await makeRequest('DELETE', token, 'attacker-user'),
    chatContext()
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean };
  assert.equal(body.success, true);

  const deletes = recordedQueries().filter((q) =>
    q.text.includes('DELETE FROM chats')
  );
  assert.equal(deletes.length, 1, 'expected the chat to be deleted');
});

test('DELETE refuses another user\'s chat even when the header matches its owner', async () => {
  useFakeDb(chatOwnedBy('victim-user'));
  const token = await makeToken('attacker-user');
  const { DELETE } = await loadRoute();
  const response = await DELETE(
    await makeRequest('DELETE', token, 'victim-user'),
    chatContext()
  );
  assert.equal(response.status, 403);

  const deletes = recordedQueries().filter((q) =>
    q.text.includes('DELETE FROM')
  );
  assert.equal(deletes.length, 0, 'the victim\'s chat must not be deleted');
});

test('rejects when there is no session cookie, even with an x-user-id header', async () => {
  useFakeDb(chatOwnedBy('session-user'));
  const { GET, DELETE } = await loadRoute();
  const getResponse = await GET(
    await makeRequest('GET', null, 'attacker-user'),
    chatContext()
  );
  assert.equal(getResponse.status, 401);
  const deleteResponse = await DELETE(
    await makeRequest('DELETE', null, 'attacker-user'),
    chatContext()
  );
  assert.equal(deleteResponse.status, 401);
});

test('rejects a forged or malformed token even with an x-user-id header', async () => {
  useFakeDb(chatOwnedBy('session-user'));
  const { GET, DELETE } = await loadRoute();
  const getResponse = await GET(
    await makeRequest('GET', 'not.a.signed.jwt', 'attacker-user'),
    chatContext()
  );
  assert.equal(getResponse.status, 401);
  const deleteResponse = await DELETE(
    await makeRequest('DELETE', 'not.a.signed.jwt', 'attacker-user'),
    chatContext()
  );
  assert.equal(deleteResponse.status, 401);
});
