// Tests for the GitHub code route (src/app/api/github/code/route.ts).
// The acting user for GET, POST and PATCH must come from the identity
// established by the verified session token (the nexus_token cookie), not
// from a client-supplied x-user-id header: a caller must not be able to read
// another user's pending changes, create branches / write or delete files /
// insert pending changes under another user's identity, or approve/reject
// another user's pending change and open a PR from it, by changing that
// header.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/github-code-hook.mjs maps 'next/server' to the real
// module, stubs 'pg' with a recording responder, resolves the '@/...' path
// aliases, replaces '@/lib/auth/middleware' with a stand-in whose requireAuth
// does NOT stamp the session identity onto request.headers, and replaces
// '@/lib/github/extended-api' with a recording stand-in so the tests can
// assert which user id reached each GitHub API call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../../tests/github-code-hook.mjs', import.meta.url);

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
  POST: (request: unknown) => Promise<Response>;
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

interface GhCall {
  name: string;
  args: unknown[];
}

interface PgQuery {
  text: string;
  params: unknown[];
}

function resetCalls(): void {
  (globalThis as Record<string, unknown>).__ghCalls = [];
  (globalThis as Record<string, unknown>).__pgQueries = [];
}

function recordedCalls(): GhCall[] {
  return (globalThis as Record<string, unknown>).__ghCalls as GhCall[];
}

function recordedQueries(): PgQuery[] {
  return (globalThis as Record<string, unknown>).__pgQueries as PgQuery[];
}

async function makeRequest(
  method: string,
  url: string,
  token: string | null,
  headerUserId: string | null,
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
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.cookie = `nexus_token=${token}`;
  if (headerUserId) headers['x-user-id'] = headerUserId;
  return new NextRequest(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// A pending change owned by 'victim-user', stored under id 42 in repo 9.
function responderForVictimPendingChange(): (text: string, params: unknown[]) => unknown {
  return (text: string) => {
    if (text.includes('FROM github_pending_changes gpc')) {
      return {
        rows: [
          {
            id: 42,
            user_id: 'victim-user',
            repo_id: 9,
            branch_name: 'ai-branch',
            file_path: 'src/a.ts',
            status: 'pending',
            repo_full_name: 'owner/name',
          },
        ],
      };
    }
    if (text.includes('FROM github_connections')) {
      return { rows: [{ id: 5 }] };
    }
    if (text.includes('FROM github_repos WHERE repo_full_name')) {
      return { rows: [{ id: 9 }] };
    }
    if (text.includes('INSERT INTO github_pending_changes')) {
      return {
        rows: [
          {
            id: 42,
            user_id: 'victim-user',
            status: 'pending',
            repo_id: 9,
            branch_name: 'ai-branch',
            change_summary: 'change',
          },
        ],
      };
    }
    if (text.includes('FROM github_pending_changes WHERE id')) {
      return {
        rows: [
          {
            id: 42,
            user_id: 'victim-user',
            status: 'pending',
            repo_id: 9,
            branch_name: 'ai-branch',
            change_summary: 'change',
          },
        ],
      };
    }
    if (text.includes('SELECT repo_full_name FROM github_repos')) {
      return { rows: [{ repo_full_name: 'owner/name' }] };
    }
    return { rows: [] };
  };
}

test('GET pending changes uses the session user id, ignoring the x-user-id header', async () => {
  resetCalls();
  (globalThis as Record<string, unknown>).__pgResponder =
    responderForVictimPendingChange();
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest(
      'GET',
      'http://localhost/api/github/code?status=pending',
      token,
      'attacker-user'
    )
  );
  assert.equal(response.status, 200);

  const queries = recordedQueries().filter((q) =>
    q.text.includes('FROM github_pending_changes gpc')
  );
  assert.equal(queries.length, 1, 'expected exactly one pending-changes query');
  assert.deepEqual(
    queries[0].params,
    ['session-user'],
    'the session user id should filter the pending changes, not the header'
  );
});

test('GET branch info uses the session user credentials, ignoring the x-user-id header', async () => {
  resetCalls();
  (globalThis as Record<string, unknown>).__pgResponder =
    responderForVictimPendingChange();
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest(
      'GET',
      'http://localhost/api/github/code?repo=owner/name&branch=main',
      token,
      'victim-user'
    )
  );
  assert.equal(response.status, 200);

  const calls = recordedCalls();
  assert.equal(calls.length, 1, 'expected exactly one GitHub API call');
  assert.equal(calls[0].name, 'getBranch');
  assert.equal(
    calls[0].args[0],
    'session-user',
    'the session user id should be used for the GitHub call'
  );
});

test('POST suggest_changes inserts the pending change under the session user id', async () => {
  resetCalls();
  (globalThis as Record<string, unknown>).__pgResponder =
    responderForVictimPendingChange();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest(
      'POST',
      'http://localhost/api/github/code',
      token,
      'victim-user',
      {
        action: 'suggest_changes',
        repo: 'owner/name',
        branch: 'ai-branch',
        from_branch: 'main',
        path: 'src/a.ts',
        content: 'hello',
        message: 'AI change',
      }
    )
  );
  assert.equal(response.status, 200);

  const inserts = recordedQueries().filter((q) =>
    q.text.includes('INSERT INTO github_pending_changes')
  );
  assert.equal(inserts.length, 1, 'expected exactly one pending-change insert');
  assert.equal(
    inserts[0].params[0],
    'session-user',
    'the pending change must be owned by the session user, not the header'
  );

  const ghCalls = recordedCalls();
  for (const call of ghCalls) {
    assert.equal(
      call.args[0],
      'session-user',
      `${call.name} should use the session user id, not the header`
    );
  }
});

test('PATCH cannot approve another user\'s pending change via the x-user-id header', async () => {
  resetCalls();
  (globalThis as Record<string, unknown>).__pgResponder =
    responderForVictimPendingChange();
  const token = await makeToken('session-user');
  const { PATCH } = await loadRoute();
  const response = await PATCH(
    await makeRequest(
      'PATCH',
      'http://localhost/api/github/code',
      token,
      'victim-user',
      { action: 'approve', pending_id: 42 }
    )
  );
  assert.equal(response.status, 404);

  const calls = recordedCalls();
  assert.equal(
    calls.length,
    0,
    'no PR should be opened from another user\'s pending change'
  );
});

test('PATCH approves the session user\'s own pending change even with a spoofed header', async () => {
  resetCalls();
  (globalThis as Record<string, unknown>).__pgResponder =
    responderForVictimPendingChange();
  const token = await makeToken('victim-user');
  const { PATCH } = await loadRoute();
  const response = await PATCH(
    await makeRequest(
      'PATCH',
      'http://localhost/api/github/code',
      token,
      'attacker-user',
      { action: 'approve', pending_id: 42 }
    )
  );
  assert.equal(response.status, 200);

  const calls = recordedCalls();
  assert.equal(calls.length, 1, 'expected exactly one GitHub API call');
  assert.equal(calls[0].name, 'createPR');
  assert.equal(
    calls[0].args[0],
    'victim-user',
    'the PR should be opened with the session user\'s credentials'
  );
});

test('GET rejects when there is no session cookie, even with an x-user-id header', async () => {
  resetCalls();
  (globalThis as Record<string, unknown>).__pgResponder =
    responderForVictimPendingChange();
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest(
      'GET',
      'http://localhost/api/github/code?status=pending',
      null,
      'attacker-user'
    )
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);
  assert.equal(recordedQueries().length, 0, 'no query should run without a session');
});
