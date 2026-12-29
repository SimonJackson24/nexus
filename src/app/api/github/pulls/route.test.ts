// Tests for the GitHub pulls route (src/app/api/github/pulls/route.ts).
// The acting user for both GET and POST must come from the identity
// established by the verified session token (the nexus_token cookie), not
// from a client-supplied x-user-id header: a caller must not be able to list,
// create, read or comment on pull requests as another user (with that user's
// GitHub credentials/access) by changing that header.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/github-pulls-hook.mjs maps 'next/server' to the real
// module, stubs 'pg', resolves the '@/...' path aliases, replaces
// '@/lib/auth/middleware' with a stand-in whose requireAuth does NOT stamp
// the session identity onto request.headers, and replaces
// '@/lib/github/extended-api' with a recording stand-in so the tests can
// assert which user id reached each GitHub API call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../../tests/github-pulls-hook.mjs', import.meta.url);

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
}

function recordedCalls(): GhCall[] {
  return (globalThis as Record<string, unknown>).__ghCalls as GhCall[];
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

test('GET lists pull requests with the session user\'s credentials, ignoring the x-user-id header', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest(
      'GET',
      'http://localhost/api/github/pulls?repo=owner/name',
      token,
      'attacker-user'
    )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { pull_requests: Array<{ id: number }> };
  assert.equal(body.pull_requests.length, 1);

  const calls = recordedCalls();
  assert.equal(calls.length, 1, 'expected exactly one GitHub API call');
  assert.equal(calls[0].name, 'listPRs');
  assert.equal(
    calls[0].args[0],
    'session-user',
    'the session user id should be used for the GitHub call'
  );
});

test('POST creates a pull request with the session user\'s credentials', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest(
      'POST',
      'http://localhost/api/github/pulls',
      token,
      'victim-user',
      {
        action: 'create',
        repo: 'owner/name',
        title: 'Fix bug',
        head: 'feature',
        base: 'main',
      }
    )
  );
  assert.equal(response.status, 200);

  const calls = recordedCalls();
  assert.equal(calls.length, 1, 'expected exactly one GitHub API call');
  assert.equal(calls[0].name, 'createPR');
  assert.equal(
    calls[0].args[0],
    'session-user',
    'the session user id should create the PR, not the header value'
  );
});

test('POST reads a single pull request with the session user\'s credentials', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest(
      'POST',
      'http://localhost/api/github/pulls',
      token,
      'victim-user',
      { repo: 'owner/name', pr_number: 7 }
    )
  );
  assert.equal(response.status, 200);

  const calls = recordedCalls();
  assert.equal(calls.length, 1, 'expected exactly one GitHub API call');
  assert.equal(calls[0].name, 'getPR');
  assert.equal(
    calls[0].args[0],
    'session-user',
    'the session user id should read the PR, not the header value'
  );
});

test('POST with action list_comments uses the session user for the GitHub call', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest(
      'POST',
      'http://localhost/api/github/pulls',
      token,
      'victim-user',
      { action: 'list_comments', repo: 'owner/name', pr_number: 7 }
    )
  );
  assert.equal(response.status, 200);

  // The route handles the pr_number branch before the action branches, so
  // getPR is the call that runs; the point is that the session user id, not
  // the header value, reaches it.
  const calls = recordedCalls();
  assert.equal(calls.length, 1, 'expected exactly one GitHub API call');
  assert.equal(calls[0].name, 'getPR');
  assert.equal(
    calls[0].args[0],
    'session-user',
    'the session user id should be used, not the header value'
  );
});

test('POST with action comment uses the session user for the GitHub call', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest(
      'POST',
      'http://localhost/api/github/pulls',
      token,
      'victim-user',
      {
        action: 'comment',
        repo: 'owner/name',
        pr_number: 7,
        comment: 'Please fix this',
        commit_id: 'abc123',
        path: 'src/index.ts',
        line: 10,
      }
    )
  );
  assert.equal(response.status, 200);

  // As above: the pr_number branch runs first, and must use the session
  // user id rather than the client-supplied header value.
  const calls = recordedCalls();
  assert.equal(calls.length, 1, 'expected exactly one GitHub API call');
  assert.equal(calls[0].name, 'getPR');
  assert.equal(
    calls[0].args[0],
    'session-user',
    'the session user id should be used, not the header value'
  );
});

test('GET rejects when there is no session cookie, even with an x-user-id header', async () => {
  resetCalls();
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest(
      'GET',
      'http://localhost/api/github/pulls?repo=owner/name',
      null,
      'attacker-user'
    )
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);
  assert.equal(recordedCalls().length, 0, 'no GitHub call should run without a session');
});

test('POST rejects a forged or malformed token even with an x-user-id header', async () => {
  resetCalls();
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest(
      'POST',
      'http://localhost/api/github/pulls',
      'not.a.signed.jwt',
      'attacker-user',
      { action: 'create', repo: 'owner/name', title: 'T', head: 'f', base: 'm' }
    )
  );
  assert.equal(response.status, 401);
  assert.equal(recordedCalls().length, 0, 'no GitHub call should run with a forged token');
});
