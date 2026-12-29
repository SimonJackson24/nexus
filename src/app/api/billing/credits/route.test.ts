// Tests for the credits route (src/app/api/billing/credits/route.ts).
// The acting user for GET must come from the identity established by the
// verified session token (the nexus_token cookie), not from a client-supplied
// x-user-id header: a caller must not be able to read another user's credits
// and credit_transactions by changing that header.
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
  GET: (request: unknown) => Promise<Response>;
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
  return new NextRequest('http://localhost/api/billing/credits', {
    method: 'GET',
    headers,
  });
}

test('GET reads the session user\'s credits, ignoring the x-user-id header', async () => {
  useFakeDb((text) => {
    if (text.includes('FROM user_subscriptions')) {
      return {
        rows: [
          {
            credits_balance: 42,
            subscription_mode: 'credits',
            tier_name: 'Pro',
            monthly_credits: 1000,
          },
        ],
      };
    }
    if (text.includes('FROM credit_transactions')) {
      return {
        rows: [
          {
            id: 'tx-1',
            user_id: 'session-user',
            amount: -5,
            created_at: '2024-01-01T00:00:00Z',
          },
        ],
      };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(await makeRequest(token, 'attacker-user'));
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    credits: number;
    transactions: Array<{ user_id: string }>;
  };
  assert.equal(body.credits, 42);
  assert.equal(body.transactions.length, 1);

  const queries = recordedQueries();
  assert.equal(queries.length, 2, 'expected the subscription and transaction queries');
  for (const q of queries) {
    assert.ok(
      q.params.includes('session-user'),
      'the session user id should be used to look up billing data'
    );
    assert.ok(
      !q.params.includes('attacker-user'),
      'the client-supplied x-user-id header must be ignored'
    );
  }
});

test('GET returns the session user\'s data even when the header names someone else', async () => {
  useFakeDb((text) => {
    if (text.includes('FROM user_subscriptions')) {
      return {
        rows: [
          {
            credits_balance: 7,
            subscription_mode: 'credits',
            tier_name: 'Free',
            monthly_credits: 100,
          },
        ],
      };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(await makeRequest(token, 'victim-user'));
  assert.equal(response.status, 200);
  const body = (await response.json()) as { credits: number };
  assert.equal(body.credits, 7);

  const queries = recordedQueries();
  for (const q of queries) {
    assert.ok(
      !q.params.includes('victim-user'),
      'the victim id from the header must not reach the database'
    );
  }
});

test('rejects when there is no session cookie, even with an x-user-id header', async () => {
  useFakeDb(() => ({ rows: [] }));
  const { GET } = await loadRoute();
  const response = await GET(await makeRequest(null, 'attacker-user'));
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);
  assert.equal(recordedQueries().length, 0, 'no query should run without a session');
});

test('rejects a forged or malformed token even with an x-user-id header', async () => {
  useFakeDb(() => ({ rows: [] }));
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest('not.a.signed.jwt', 'attacker-user')
  );
  assert.equal(response.status, 401);
  assert.equal(recordedQueries().length, 0, 'no query should run with a forged token');
});
