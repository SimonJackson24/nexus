// Tests for the GitHub OAuth callback route (src/app/api/github/callback/route.ts).
// The user the GitHub connection is linked to must come from the identity
// established by the verified session token (the nexus_token cookie), not
// from a client-supplied x-user-id header: a caller must not be able to link
// their GitHub connection (and access token) to another user's account by
// changing that header.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/github-callback-hook.mjs maps 'next/server' to the real
// module, stubs 'pg' with a recording responder, resolves the '@/...' path
// aliases, replaces '@/lib/auth/middleware' with a stand-in whose requireAuth
// does NOT stamp the session identity onto request.headers, and replaces
// '@/lib/github/api-service' with a recording stand-in. The test also stubs
// global fetch (the token exchange) and records the queries that reach the
// database so it can assert which user id was stored.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../../tests/github-callback-hook.mjs', import.meta.url);

// The auth module resolves NEXUS_SECRET_KEY at import time and fails closed;
// encryptApiKey requires API_KEY_ENCRYPTION_KEY.
const SECRET = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
process.env.NEXUS_SECRET_KEY = SECRET;
process.env.API_KEY_ENCRYPTION_KEY = 'callback-test-encryption-key-32-bytes!!';

const routeUrl = pathToFileURL(path.join(here, 'route.ts')).href;
const authUrl = pathToFileURL(
  path.join(here, '..', '..', '..', '..', 'lib', 'auth', 'index.ts')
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

interface PgQuery {
  text: string;
  params: unknown[];
}

function resetRecordings(): void {
  (globalThis as Record<string, unknown>).__pgQueries = [];
  (globalThis as Record<string, unknown>).__ghUserCalls = [];
}

function recordedQueries(): PgQuery[] {
  return (globalThis as Record<string, unknown>).__pgQueries as PgQuery[];
}

function recordedGitHubUserCalls(): unknown[] {
  return (globalThis as Record<string, unknown>).__ghUserCalls as unknown[];
}

// Stub the token exchange with GitHub and answer the upsert query.
function stubGithubAndDb(): void {
  const originalFetch = globalThis.fetch;
  (globalThis as Record<string, unknown>).__originalFetch = originalFetch;
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => ({
      access_token: 'gho_test_access_token',
      scope: 'repo,read:user,read:org',
    }),
  })) as unknown as typeof fetch;
  (globalThis as Record<string, unknown>).__pgResponder = () => ({
    rows: [
      {
        id: 7,
        user_id: 'session-user',
        github_username: 'octocat',
        github_avatar_url: 'https://example.com/a.png',
      },
    ],
  });
}

function restoreFetch(): void {
  globalThis.fetch = (globalThis as Record<string, unknown>)
    .__originalFetch as typeof fetch;
}

async function makeRequest(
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
  const cookies: string[] = [];
  if (token) cookies.push(`nexus_token=${token}`);
  // The state cookie set by the authorize step; the body must match it.
  cookies.push('github_oauth_state=test-state');
  headers.cookie = cookies.join('; ');
  if (headerUserId) headers['x-user-id'] = headerUserId;
  return new NextRequest('http://localhost/api/github/callback', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

test('links the connection to the session user, ignoring the x-user-id header', async () => {
  resetRecordings();
  stubGithubAndDb();
  try {
    const token = await makeToken('session-user');
    const { POST } = await loadRoute();
    const response = await POST(
      await makeRequest(token, 'attacker-user', {
        code: 'auth-code',
        state: 'test-state',
      })
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { success: boolean };
    assert.equal(body.success, true);

    const queries = recordedQueries();
    assert.equal(queries.length, 1, 'expected exactly one database query');
    assert.match(queries[0].text, /INSERT INTO github_connections/);
    assert.equal(
      queries[0].params[0],
      'session-user',
      'the connection must be linked to the session user, not the header value'
    );
    assert.equal(
      recordedGitHubUserCalls().length,
      1,
      'the GitHub user lookup should have run'
    );
  } finally {
    restoreFetch();
  }
});

test('rejects when there is no session cookie, even with an x-user-id header', async () => {
  resetRecordings();
  stubGithubAndDb();
  try {
    const { POST } = await loadRoute();
    const response = await POST(
      await makeRequest(null, 'attacker-user', {
        code: 'auth-code',
        state: 'test-state',
      })
    );
    assert.equal(response.status, 401);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /authentication required/i);
    assert.equal(
      recordedQueries().length,
      0,
      'no connection should be stored without a session'
    );
  } finally {
    restoreFetch();
  }
});

test('rejects a forged or malformed token even with an x-user-id header', async () => {
  resetRecordings();
  stubGithubAndDb();
  try {
    const { POST } = await loadRoute();
    const response = await POST(
      await makeRequest('not.a.signed.jwt', 'attacker-user', {
        code: 'auth-code',
        state: 'test-state',
      })
    );
    assert.equal(response.status, 401);
    assert.equal(
      recordedQueries().length,
      0,
      'no connection should be stored with a forged token'
    );
  } finally {
    restoreFetch();
  }
});
