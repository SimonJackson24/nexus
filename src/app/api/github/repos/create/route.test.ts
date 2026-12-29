// Tests for the GitHub repo creation route
// (src/app/api/github/repos/create/route.ts).
// The acting user must come from the identity established by the verified
// session token (the nexus_token cookie), not from a client-supplied
// x-user-id header: a signed-in caller must not be able to create
// repositories or commit files against another user's GitHub account by
// changing that header. The files array must also be validated entry by
// entry: paths containing '..', leading '/' or '\', and unbounded file
// counts/sizes must be rejected before anything is created or committed.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/repos-create-hook.mjs maps 'next/server' to the real
// module, stubs 'pg', resolves the '@/...' path aliases, replaces
// '@/lib/auth/middleware' with a stand-in whose requireAuth does NOT stamp
// the session identity onto request.headers, and replaces
// '@/lib/github/create-repo' with a recording stand-in so the tests can
// assert which user id reached each helper.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../../../tests/repos-create-hook.mjs', import.meta.url);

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

interface RepoCall {
  name: string;
  args: unknown[];
}

function resetCalls(): void {
  (globalThis as Record<string, unknown>).__repoCalls = [];
}

function recordedCalls(): RepoCall[] {
  return (globalThis as Record<string, unknown>).__repoCalls as RepoCall[];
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
  return new NextRequest('http://localhost/api/github/repos/create', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

test('creates the repository for the session user, ignoring the x-user-id header', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(token, 'attacker-user', { name: 'test-repo' })
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    success: boolean;
    repo: { full_name: string };
  };
  assert.equal(body.success, true);
  assert.equal(body.repo.full_name, 'session-user/test-repo');

  const calls = recordedCalls();
  const createCall = calls.find((c) => c.name === 'createRepository');
  assert.ok(createCall, 'expected createRepository to run');
  assert.equal(
    createCall.args[0],
    'session-user',
    'the session user id should be used to create the repository'
  );
});

test('commits files for the session user, ignoring the x-user-id header', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(token, 'attacker-user', {
      name: 'test-repo',
      files: [{ path: 'README.md', content: '# hello\n' }],
    })
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean; files_committed: number };
  assert.equal(body.success, true);
  assert.equal(body.files_committed, 1);

  const calls = recordedCalls();
  const commitCall = calls.find((c) => c.name === 'commitInitialFiles');
  assert.ok(commitCall, 'expected commitInitialFiles to run');
  assert.equal(
    commitCall.args[0],
    'session-user',
    'the session user id should be used to commit the files'
  );
  assert.equal(commitCall.args[1], 'session-user');
  assert.equal(commitCall.args[2], 'test-repo');
});

test('rejects file paths containing ".." before creating anything', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(token, 'attacker-user', {
      name: 'test-repo',
      files: [{ path: '../escape.txt', content: 'x' }],
    })
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /\.\./);
  assert.equal(
    recordedCalls().length,
    0,
    'no repository or commit should run for an invalid file path'
  );
});

test('rejects absolute file paths (leading "/" or "\\")', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  for (const badPath of ['/etc/passwd', '\\windows\\file.txt']) {
    const response = await POST(
      await postRequest(token, 'attacker-user', {
        name: 'test-repo',
        files: [{ path: badPath, content: 'x' }],
      })
    );
    assert.equal(response.status, 400, `expected 400 for path ${badPath}`);
  }
  assert.equal(recordedCalls().length, 0);
});

test('rejects an unbounded number of files', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const files = Array.from({ length: 101 }, (_, i) => ({
    path: `file-${i}.txt`,
    content: 'x',
  }));
  const response = await POST(
    await postRequest(token, 'attacker-user', { name: 'test-repo', files })
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /too many files/i);
  assert.equal(recordedCalls().length, 0);
});

test('rejects a file larger than the per-file size limit', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(token, 'attacker-user', {
      name: 'test-repo',
      files: [{ path: 'big.txt', content: 'x'.repeat(1024 * 1024 + 1) }],
    })
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /maximum size/i);
  assert.equal(recordedCalls().length, 0);
});

test('rejects file entries without string content', async () => {
  resetCalls();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(token, 'attacker-user', {
      name: 'test-repo',
      files: [{ path: 'README.md', content: 42 }],
    })
  );
  assert.equal(response.status, 400);
  assert.equal(recordedCalls().length, 0);
});

test('rejects when there is no session cookie, even with an x-user-id header', async () => {
  resetCalls();
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(null, 'attacker-user', { name: 'test-repo' })
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);
  assert.equal(recordedCalls().length, 0, 'no repository call should run without a session');
});

test('rejects a forged or malformed token even with an x-user-id header', async () => {
  resetCalls();
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest('not.a.signed.jwt', 'attacker-user', { name: 'test-repo' })
  );
  assert.equal(response.status, 401);
  assert.equal(recordedCalls().length, 0, 'no repository call should run with a forged token');
});
