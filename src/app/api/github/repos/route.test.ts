// Tests for the GitHub repos route (src/app/api/github/repos/route.ts).
// The acting user for GET and DELETE must come from the identity established
// by the verified session token (the nexus_token cookie), not from a
// client-supplied x-user-id header: a signed-in caller must not be able to
// read another user's GitHub repositories and connections, or delete that
// user's connection, by changing that header.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/repos-hook.mjs maps 'next/server' to the real module,
// stubs 'pg' (recording queries so the tests can assert which user id
// reached the database), resolves the '@/...' path aliases, replaces
// '@/lib/auth/middleware' with a stand-in whose requireAuth does NOT stamp
// the session identity onto request.headers, and replaces
// '@/lib/github/api-service' with a recording stand-in so the tests can
// assert which user id reached each GitHub API call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../../tests/repos-hook.mjs', import.meta.url);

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
  GET: (request: unknown) => Promise<Response>;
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

interface GhCall {
  name: string;
  args: unknown[];
}

function resetCalls(): void {
  (globalThis as Record<string, unknown>).__ghCalls = [];
  (globalThis as Record<string, unknown>).__pgQueries = [];
}

function recordedCalls(): GhCall[] {
  return (globalThis as Record<string, unknown>).__ghCalls as GhCall[];
}

function recordedQueries(): Array<{ text: string; params: unknown[] }> {
  return (globalThis as Record<string, unknown>).__pgQueries as Array<{
    text: string;
    params: unknown[];
  }>;
}

function useFakeDb(responder: (text: string) => { rows: unknown[] }): void {
  (globalThis as Record<string, unknown>).__pgQueries = [];
  (
    globalThis as Record<string, unknown>
  ).__pgResponder = (text: string) => responder(text);
}

async function makeRequest(
  url: string,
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
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.cookie = `nexus_token=${token}`;
  if (headerUserId) headers['x-user-id'] = headerUserId;
  return new NextRequest(url, { method, headers });
}

test('GET lists the session user\'s repos, ignoring the x-user-id header', async () => {
  resetCalls();
  useFakeDb(() => ({
    rows: [
      {
        repo_id: 'r1',
        repo_name: 'victim-repo',
        repo_full_name: 'victim/victim-repo',
        repo_description: null,
        repo_url: 'https://github.com/victim/victim-repo',
        default_branch: 'main',
        is_private: false,
        language: 'TypeScript',
        last_synced_at: '2024-01-01T00:00:00Z',
      },
    ],
  }));
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest(
      'http://localhost/api/github/repos',
      'GET',
      token,
      'victim-user'
    )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { connected: boolean; repos: unknown[] };
  assert.equal(body.connected, true);
  assert.equal(body.repos.length, 1);

  const calls = recordedCalls();
  const tokenCall = calls.find((c) => c.name === 'getGitHubAccessToken');
  assert.ok(tokenCall, 'expected getGitHubAccessToken to run');
  assert.equal(
    tokenCall.args[0],
    'session-user',
    'the session user id should be used to look up the GitHub access token'
  );

  const queries = recordedQueries();
  assert.ok(queries.length > 0, 'expected the cached-repos query to run');
  for (const q of queries) {
    assert.ok(
      q.params.includes('session-user'),
      'the session user id should be used to look up repos'
    );
    assert.ok(
      !q.params.includes('victim-user'),
      'the client-supplied x-user-id header must be ignored'
    );
  }
});

test('GET syncs the session user\'s connection, ignoring the x-user-id header', async () => {
  resetCalls();
  useFakeDb((text) => {
    if (text.includes('FROM github_connections')) {
      return { rows: [{ id: 'conn-1' }] };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest(
      'http://localhost/api/github/repos?sync=true',
      'GET',
      token,
      'victim-user'
    )
  );
  assert.equal(response.status, 200);

  const calls = recordedCalls();
  const syncCall = calls.find((c) => c.name === 'syncUserRepos');
  assert.ok(syncCall, 'expected syncUserRepos to run');
  assert.equal(
    syncCall.args[0],
    'session-user',
    'the session user id should be used for the sync, not the header'
  );
  assert.equal(syncCall.args[1], 'conn-1');
});

test('DELETE removes the session user\'s own connection, ignoring the x-user-id header', async () => {
  resetCalls();
  useFakeDb((text) => {
    if (text.includes('FROM github_connections WHERE id')) {
      return { rows: [{ id: 'conn-1', user_id: 'session-user' }] };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { DELETE } = await loadRoute();
  const response = await DELETE(
    await makeRequest(
      'http://localhost/api/github/repos?connection_id=conn-1',
      'DELETE',
      token,
      'someone-else'
    )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean };
  assert.equal(body.success, true);

  const deletes = recordedQueries().filter((q) =>
    q.text.includes('DELETE FROM github_connections')
  );
  assert.equal(deletes.length, 1, 'the connection should be deleted');
  assert.deepEqual(deletes[0].params, ['conn-1']);
});

test('DELETE rejects a spoofed header naming the connection owner', async () => {
  resetCalls();
  useFakeDb((text) => {
    if (text.includes('FROM github_connections WHERE id')) {
      return { rows: [{ id: 'conn-1', user_id: 'victim-user' }] };
    }
    return { rows: [] };
  });
  const token = await makeToken('attacker-user');
  const { DELETE } = await loadRoute();
  const response = await DELETE(
    await makeRequest(
      'http://localhost/api/github/repos?connection_id=conn-1',
      'DELETE',
      token,
      'victim-user'
    )
  );
  assert.equal(response.status, 403);

  const deletes = recordedQueries().filter((q) =>
    q.text.includes('DELETE FROM github_connections')
  );
  assert.equal(
    deletes.length,
    0,
    'the attacker must not delete the victim\'s connection'
  );
});

test('GET rejects when there is no session cookie, even with an x-user-id header', async () => {
  resetCalls();
  useFakeDb(() => ({ rows: [] }));
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest(
      'http://localhost/api/github/repos',
      'GET',
      null,
      'attacker-user'
    )
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);
  assert.equal(recordedCalls().length, 0, 'no GitHub call should run without a session');
  assert.equal(recordedQueries().length, 0, 'no query should run without a session');
});

test('DELETE rejects a forged or malformed token even with an x-user-id header', async () => {
  resetCalls();
  useFakeDb(() => ({ rows: [] }));
  const { DELETE } = await loadRoute();
  const response = await DELETE(
    await makeRequest(
      'http://localhost/api/github/repos?connection_id=conn-1',
      'DELETE',
      'not.a.signed.jwt',
      'attacker-user'
    )
  );
  assert.equal(response.status, 401);
  assert.equal(recordedQueries().length, 0, 'no query should run with a forged token');
});
