// Tests for the GitHub files route (src/app/api/github/files/route.ts).
// The acting user for both GET and POST must come from the identity
// established by the verified session token (the nexus_token cookie), not
// from a client-supplied x-user-id header: a caller must not be able to read
// another user's repository files or file content, or search another user's
// code, by changing that header.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/github-files-hook.mjs maps 'next/server' to the real
// module, stubs 'pg', resolves the '@/...' path aliases, replaces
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
register('../../../../../tests/github-files-hook.mjs', import.meta.url);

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

test('GET lists repo files with the session user\'s credentials, ignoring the x-user-id header', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest(
      'GET',
      'http://localhost/api/github/files?repo=owner/name',
      token,
      'attacker-user'
    )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { type: string; items: Array<{ path: string }> };
  assert.equal(body.type, 'tree');

  const calls = recordedCalls();
  const tokenCall = calls.find((c) => c.name === 'getGitHubAccessToken');
  assert.ok(tokenCall, 'expected the GitHub access token lookup to run');
  assert.equal(
    tokenCall.args[0],
    'session-user',
    'the session user id should be used to look up the GitHub token'
  );

  const treeCall = calls.find((c) => c.name === 'getRepoTree');
  assert.ok(treeCall, 'expected the repo tree fetch to run');
  assert.equal(
    treeCall.args[2],
    'gh-token-for-session-user',
    'the session user\'s token should reach the GitHub API'
  );
});

test('GET code search uses the session user\'s credentials', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest(
      'GET',
      'http://localhost/api/github/files?repo=owner/name&q=todo',
      token,
      'victim-user'
    )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { type: string; total_count: number };
  assert.equal(body.type, 'search');
  assert.equal(body.total_count, 1);

  const calls = recordedCalls();
  const tokenCall = calls.find((c) => c.name === 'getGitHubAccessToken');
  assert.ok(tokenCall, 'expected the GitHub access token lookup to run');
  assert.equal(
    tokenCall.args[0],
    'session-user',
    'the victim id from the header must not reach the GitHub API'
  );
});

test('POST fetches file content with the session user\'s credentials', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest(
      'POST',
      'http://localhost/api/github/files',
      token,
      'attacker-user',
      { repo: 'owner/name', path: 'README.md' }
    )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { content: string };
  assert.equal(body.content, 'hello from owner/name');

  const calls = recordedCalls();
  const tokenCall = calls.find((c) => c.name === 'getGitHubAccessToken');
  assert.ok(tokenCall, 'expected the GitHub access token lookup to run');
  assert.equal(
    tokenCall.args[0],
    'session-user',
    'the session user id should be used to look up the GitHub token'
  );

  const contentCall = calls.find((c) => c.name === 'getFileContent');
  assert.ok(contentCall, 'expected the file content fetch to run');
  assert.equal(
    contentCall.args[3],
    'gh-token-for-session-user',
    'the session user\'s token should reach the GitHub API'
  );
});

test('GET rejects when there is no session cookie, even with an x-user-id header', async () => {
  resetCalls();
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest(
      'GET',
      'http://localhost/api/github/files?repo=owner/name',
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
      'http://localhost/api/github/files',
      'not.a.signed.jwt',
      'attacker-user',
      { repo: 'owner/name', path: 'README.md' }
    )
  );
  assert.equal(response.status, 401);
  assert.equal(recordedCalls().length, 0, 'no GitHub call should run with a forged token');
});
