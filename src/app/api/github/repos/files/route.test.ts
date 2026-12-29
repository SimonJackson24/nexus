// Tests for the GitHub repo files route
// (src/app/api/github/repos/files/route.ts).
// The acting user must come from the identity established by the verified
// session token (the nexus_token cookie), not from a client-supplied
// x-user-id header: a signed-in caller must not be able to create or
// overwrite files in another user's repositories with that user's GitHub
// access token by changing that header.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/repos-files-hook.mjs maps 'next/server' to the real
// module, stubs 'pg', resolves the '@/...' path aliases, replaces
// '@/lib/auth/middleware' with a stand-in whose requireAuth does NOT stamp
// the session identity onto request.headers, and replaces
// '@/lib/github/api-service' and '@/lib/github/extended-api' with recording
// stand-ins so the tests can assert which user id reached each GitHub API
// call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../../../tests/repos-files-hook.mjs', import.meta.url);

// The auth module resolves NEXUS_SECRET_KEY at import time and fails closed.
const SECRET = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
process.env.NEXUS_SECRET_KEY = SECRET;

const routeUrl = pathToFileURL(path.join(here, 'route.ts')).href;
const authUrl = pathToFileURL(
  path.join(here, '..', '..', '..', '..', '..', 'lib', 'auth', 'index.ts')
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

async function postRequest(
  token: string | null,
  headerUserId: string | null,
  body: unknown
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
  return new NextRequest('http://localhost/api/github/repos/files', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

const validBody = {
  owner: 'victim-user',
  repo: 'victim-repo',
  path: 'README.md',
  content: '# hello\n',
  message: 'update README',
};

test('commits the file with the session user\'s credentials, ignoring the x-user-id header', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(token, 'attacker-user', validBody)
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean; path: string };
  assert.equal(body.success, true);
  assert.equal(body.path, 'README.md');

  const calls = recordedCalls();
  const tokenCall = calls.find((c) => c.name === 'getGitHubAccessToken');
  assert.ok(tokenCall, 'expected getGitHubAccessToken to run');
  assert.equal(
    tokenCall.args[0],
    'session-user',
    'the session user id should be used to look up the GitHub access token'
  );

  const commitCall = calls.find((c) => c.name === 'createOrUpdateFile');
  assert.ok(commitCall, 'expected createOrUpdateFile to run');
  assert.equal(
    commitCall.args[0],
    'session-user',
    'the session user id should be used for the GitHub commit, not the header'
  );
  assert.equal(commitCall.args[1], 'victim-user');
  assert.equal(commitCall.args[2], 'victim-repo');
});

test('the GitHub access token used belongs to the session user, not the header user', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(token, 'victim-user', validBody)
  );
  assert.equal(response.status, 200);

  const calls = recordedCalls();
  const tokenCall = calls.find((c) => c.name === 'getGitHubAccessToken');
  assert.ok(tokenCall);
  assert.equal(tokenCall.args[0], 'session-user');
  const commitCall = calls.find((c) => c.name === 'createOrUpdateFile');
  assert.ok(commitCall);
  assert.equal(
    commitCall.args[0],
    'session-user',
    'the victim id from the header must not reach the GitHub API'
  );
});

test('rejects when there is no session cookie, even with an x-user-id header', async () => {
  resetCalls();
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(null, 'attacker-user', validBody)
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);
  assert.equal(
    recordedCalls().length,
    0,
    'no GitHub call should run without a session'
  );
});

test('rejects a forged or malformed token even with an x-user-id header', async () => {
  resetCalls();
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest('not.a.signed.jwt', 'attacker-user', validBody)
  );
  assert.equal(response.status, 401);
  assert.equal(
    recordedCalls().length,
    0,
    'no GitHub call should run with a forged token'
  );
});

test('still validates required fields and paths for an authenticated session user', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();

  const missingResponse = await POST(
    await postRequest(token, 'attacker-user', { owner: 'o', repo: 'r' })
  );
  assert.equal(missingResponse.status, 400);

  const badPathResponse = await POST(
    await postRequest(token, 'attacker-user', {
      ...validBody,
      path: '../escape.txt',
    })
  );
  assert.equal(badPathResponse.status, 400);
  const body = (await badPathResponse.json()) as { error: string };
  assert.match(body.error, /\.\./);

  assert.equal(
    recordedCalls().length,
    0,
    'no GitHub call should run for invalid input'
  );
});
