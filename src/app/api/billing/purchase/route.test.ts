// Tests for the purchase route (src/app/api/billing/purchase/route.ts).
// The owner of the payment record must come from the identity established
// by the verified session token (the nexus_token cookie), not from a
// client-supplied x-user-id header: a signed-in caller must not be able to
// create a payment/credit record attributed to another user by changing
// that header.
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
  headerUserId: string | null,
  body: unknown
): Promise<unknown> {
  const { NextRequest } = (await import('next/server.js')) as {
    NextRequest: new (
      input: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string }
    ) => unknown;
  };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.cookie = `nexus_token=${token}`;
  if (headerUserId) headers['x-user-id'] = headerUserId;
  return new NextRequest('http://localhost/api/billing/purchase', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

// A fake database that answers the package/plan lookup and the payment
// insert, recording every query so tests can inspect the parameters.
function usePurchaseDb(): void {
  useFakeDb((text) => {
    if (text.includes('FROM credit_packages')) {
      return {
        rows: [
          {
            id: 'pkg-1',
            name: 'Starter Pack',
            price_pence: 500,
            credits_amount: 100,
            currency: 'GBP',
          },
        ],
      };
    }
    if (text.includes('FROM subscription_tiers')) {
      return {
        rows: [
          {
            id: 'plan-1',
            name: 'Pro Plan',
            price_pence_monthly: 1000,
            monthly_credits: 500,
            currency: 'GBP',
          },
        ],
      };
    }
    if (text.includes('INSERT INTO payments')) {
      return {
        rows: [
          {
            id: 'pay-1',
            amount_pence: 500,
            currency: 'GBP',
          },
        ],
      };
    }
    return { rows: [] };
  });
}

test('POST attributes the payment to the session user, ignoring the x-user-id header', async () => {
  usePurchaseDb();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest(token, 'attacker-user', { package_id: 'pkg-1' })
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { payment_id: string };
  assert.equal(body.payment_id, 'pay-1');

  const inserts = recordedQueries().filter((q) =>
    q.text.includes('INSERT INTO payments')
  );
  assert.equal(inserts.length, 1, 'expected one INSERT query');
  assert.ok(
    inserts[0].params.includes('session-user'),
    'the session user id should own the payment record'
  );
  assert.ok(
    !inserts[0].params.includes('attacker-user'),
    'the client-supplied x-user-id header must be ignored'
  );
});

test('POST attributes a plan purchase to the session user, ignoring the x-user-id header', async () => {
  usePurchaseDb();
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest(token, 'victim-user', { plan_id: 'plan-1' })
  );
  assert.equal(response.status, 200);

  const inserts = recordedQueries().filter((q) =>
    q.text.includes('INSERT INTO payments')
  );
  assert.equal(inserts.length, 1, 'expected one INSERT query');
  assert.ok(
    inserts[0].params.includes('session-user'),
    'the session user id should own the payment record'
  );
  assert.ok(
    !inserts[0].params.includes('victim-user'),
    'the client-supplied x-user-id header must be ignored'
  );
});

test('rejects when there is no session cookie, even with an x-user-id header', async () => {
  usePurchaseDb();
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest(null, 'attacker-user', { package_id: 'pkg-1' })
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);

  const inserts = recordedQueries().filter((q) =>
    q.text.includes('INSERT INTO payments')
  );
  assert.equal(inserts.length, 0, 'no payment should be created');
});

test('rejects a forged or malformed token even with an x-user-id header', async () => {
  usePurchaseDb();
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest('not.a.signed.jwt', 'attacker-user', { package_id: 'pkg-1' })
  );
  assert.equal(response.status, 401);

  const inserts = recordedQueries().filter((q) =>
    q.text.includes('INSERT INTO payments')
  );
  assert.equal(inserts.length, 0, 'no payment should be created');
});
