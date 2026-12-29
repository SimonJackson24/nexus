// Tests for the Revolut webhook route
// (src/app/api/billing/webhook/revolut/route.ts).
//
// 1) The endpoint must verify the revolut-signature header as an
//    HMAC-SHA256 of the raw request body keyed with the shared webhook
//    secret (NEXUS_SECRET_KEY) and reject with 401 when it is missing or
//    wrong, so an unauthenticated caller cannot forge payment events.
// 2) The credit amount added to a user's balance must come from the
//    server-side credit_packages record, not from the stored payment
//    metadata, and must be a positive finite number.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/api-keys-hook.mjs maps 'next/server' to the real
// module, stubs 'pg' (recording queries so the tests can assert which
// values reached the database), and resolves the '@/...' path aliases.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../../../tests/api-keys-hook.mjs', import.meta.url);

// The secret resolver fails closed on missing/placeholder values.
const SECRET = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
process.env.NEXUS_SECRET_KEY = SECRET;

const routeUrl = pathToFileURL(path.join(here, 'route.ts')).href;

// Each import uses a distinct query string so the module is evaluated fresh.
let importCounter = 0;
function loadRoute(): Promise<{
  POST: (request: unknown) => Promise<Response>;
}> {
  importCounter += 1;
  return import(`${routeUrl}?case=${importCounter}`);
}

function sign(body: string): string {
  return crypto.createHmac('sha256', SECRET).update(body).digest('hex');
}

function useFakeDb(responder: (text: string) => { rows: unknown[] }): void {
  (globalThis as Record<string, unknown>).__pgQueries = [];
  (
    globalThis as Record<string, unknown>
  ).__pgResponder = (text: string) => responder(text);
}

// A fake database that answers the payment lookup and the package lookup.
// The stored payment metadata claims 999999 credits; the server-side
// package record says 100, so a correct route must grant 100.
function useWebhookDb(creditsAmount: unknown = 100): void {
  useFakeDb((text) => {
    if (text.includes('FROM payments')) {
      return {
        rows: [
          {
            user_id: 'user-1',
            metadata: JSON.stringify({
              package_id: 'pkg-1',
              credits: 999999,
            }),
          },
        ],
      };
    }
    if (text.includes('FROM credit_packages')) {
      return { rows: [{ credits_amount: creditsAmount }] };
    }
    return { rows: [] };
  });
}

function recordedQueries(): Array<{ text: string; params: unknown[] }> {
  return (globalThis as Record<string, unknown>).__pgQueries as Array<{
    text: string;
    params: unknown[];
  }>;
}

const EVENT_BODY = JSON.stringify({
  event: 'payment_completed',
  data: { order_id: 'order-1', payment_id: 'pay-1' },
});

async function makeRequest(
  body: string,
  signature: string | null
): Promise<unknown> {
  const { NextRequest } = (await import('next/server.js')) as {
    NextRequest: new (
      input: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string }
    ) => unknown;
  };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (signature !== null) headers['revolut-signature'] = signature;
  return new NextRequest('http://localhost/api/billing/webhook/revolut', {
    method: 'POST',
    headers,
    body,
  });
}

test('rejects with 401 when the signature header is missing', async () => {
  useWebhookDb();
  const { POST } = await loadRoute();
  const response = await POST(await makeRequest(EVENT_BODY, null));
  assert.equal(response.status, 401);

  const updates = recordedQueries().filter((q) =>
    q.text.includes('UPDATE payments')
  );
  assert.equal(updates.length, 0, 'no event should be acted on');
});

test('rejects with 401 when the signature does not match the body', async () => {
  useWebhookDb();
  const { POST } = await loadRoute();
  // A signature over a different body must not be accepted.
  const response = await POST(
    await makeRequest(EVENT_BODY, sign(JSON.stringify({ event: 'other' })))
  );
  assert.equal(response.status, 401);

  const updates = recordedQueries().filter((q) =>
    q.text.includes('UPDATE payments')
  );
  assert.equal(updates.length, 0, 'no event should be acted on');
});

test('accepts a correctly signed event and grants the package credits', async () => {
  useWebhookDb(100);
  const { POST } = await loadRoute();
  const response = await POST(await makeRequest(EVENT_BODY, sign(EVENT_BODY)));
  assert.equal(response.status, 200);

  const inserts = recordedQueries().filter((q) =>
    q.text.includes('INSERT INTO user_credits')
  );
  assert.equal(inserts.length, 1, 'expected one credit insert');
  assert.equal(
    inserts[0].params[1],
    100,
    'the credit amount must come from the server-side package record'
  );
  assert.ok(
    !inserts[0].params.includes(999999),
    'the stored metadata credits must be ignored'
  );
});

test('accepts a sha256= prefixed signature', async () => {
  useWebhookDb(100);
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest(EVENT_BODY, `sha256=${sign(EVENT_BODY)}`)
  );
  assert.equal(response.status, 200);
});

test('does not grant credits when the package record has a non-positive amount', async () => {
  useWebhookDb(-5);
  const { POST } = await loadRoute();
  const response = await POST(await makeRequest(EVENT_BODY, sign(EVENT_BODY)));
  assert.equal(response.status, 200);

  const inserts = recordedQueries().filter((q) =>
    q.text.includes('INSERT INTO user_credits')
  );
  assert.equal(inserts.length, 0, 'a negative amount must not be granted');
});

test('does not grant credits when the package record amount is not a number', async () => {
  useWebhookDb('lots');
  const { POST } = await loadRoute();
  const response = await POST(await makeRequest(EVENT_BODY, sign(EVENT_BODY)));
  assert.equal(response.status, 200);

  const inserts = recordedQueries().filter((q) =>
    q.text.includes('INSERT INTO user_credits')
  );
  assert.equal(inserts.length, 0, 'a non-numeric amount must not be granted');
});
