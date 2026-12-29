// Tests for the subscription route (src/app/api/billing/subscription/route.ts).
//
// The acting user for every handler (GET, POST, PATCH, DELETE) must come from
// the identity established by the verified session token (the nexus_token
// cookie), not from a client-supplied x-user-id header: a caller must not be
// able to read, change or cancel another user's subscription by changing that
// header. In addition, POST must validate subscription_mode ('credits' or
// 'byok'), and a paid tier may only be granted (POST or PATCH) when a
// completed payment for that plan exists for the user, so a caller cannot
// grant themselves a paid tier and its credits for free.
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
  POST: (request: unknown) => Promise<Response>;
  PATCH: (request: unknown) => Promise<Response>;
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
  method: string,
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
  return new NextRequest('http://localhost/api/billing/subscription', {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const FREE_TIER = {
  id: 'free',
  name: 'Free',
  price_pence_monthly: 0,
  monthly_credits: 50,
  currency: 'GBP',
  is_active: true,
};

const PRO_TIER = {
  id: 'pro',
  name: 'Pro',
  price_pence_monthly: 2999,
  monthly_credits: 2000,
  currency: 'GBP',
  is_active: true,
};

test("GET reads the session user's subscription, ignoring the x-user-id header", async () => {
  useFakeDb((text) => {
    if (text.includes('FROM user_subscriptions us')) {
      return {
        rows: [
          {
            id: 'sub-1',
            user_id: 'session-user',
            tier_id: 'free',
            status: 'active',
            subscription_mode: 'credits',
            credits_balance: 10,
            credits_this_cycle: 0,
            name: 'Free',
            price_pence_monthly: 0,
            monthly_credits: 50,
            currency: 'GBP',
            is_active: true,
          },
        ],
      };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { GET } = await loadRoute();
  const response = await GET(await makeRequest('GET', token, 'attacker-user'));
  assert.equal(response.status, 200);

  const queries = recordedQueries();
  assert.ok(queries.length >= 1);
  for (const q of queries) {
    assert.ok(
      q.params.includes('session-user'),
      'the session user id should be used to look up the subscription'
    );
    assert.ok(
      !q.params.includes('attacker-user'),
      'the client-supplied x-user-id header must be ignored'
    );
  }
});

test('POST attributes the subscription to the session user, ignoring the header', async () => {
  useFakeDb((text) => {
    if (text.includes('FROM subscription_tiers')) {
      return { rows: [FREE_TIER] };
    }
    if (text.includes('FROM user_subscriptions WHERE user_id')) {
      return { rows: [] };
    }
    if (text.includes('INSERT INTO user_subscriptions')) {
      return {
        rows: [
          {
            id: 'sub-new',
            user_id: 'session-user',
            tier_id: 'free',
            subscription_mode: 'credits',
            status: 'active',
            credits_balance: 50,
          },
        ],
      };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest('POST', token, 'attacker-user', { tier_id: 'free' })
  );
  assert.equal(response.status, 200);

  const insert = recordedQueries().find((q) =>
    q.text.includes('INSERT INTO user_subscriptions')
  );
  assert.ok(insert, 'expected an INSERT into user_subscriptions');
  assert.ok(
    insert.params.includes('session-user'),
    'the session user id should be written to the subscription'
  );
  assert.ok(
    !insert.params.includes('attacker-user'),
    'the client-supplied x-user-id header must be ignored'
  );
});

test('POST rejects an invalid subscription_mode', async () => {
  useFakeDb(() => ({ rows: [] }));
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest('POST', token, null, {
      tier_id: 'free',
      subscription_mode: 'diamond',
    })
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /invalid subscription mode/i);
  const writes = recordedQueries().filter((q) =>
    /INSERT INTO user_subscriptions|UPDATE user_subscriptions/.test(q.text)
  );
  assert.equal(writes.length, 0, 'no write should happen for an invalid mode');
});

test('POST rejects a paid tier without a completed payment', async () => {
  useFakeDb((text) => {
    if (text.includes('FROM subscription_tiers')) {
      return { rows: [PRO_TIER] };
    }
    if (text.includes('FROM payments')) {
      return { rows: [] };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest('POST', token, null, { tier_id: 'pro' })
  );
  assert.equal(response.status, 402);
  const writes = recordedQueries().filter((q) =>
    /INSERT INTO user_subscriptions|UPDATE user_subscriptions/.test(q.text)
  );
  assert.equal(
    writes.length,
    0,
    'a paid tier must not be granted without a completed payment'
  );
});

test('POST grants a paid tier when a completed payment exists', async () => {
  useFakeDb((text) => {
    if (text.includes('FROM subscription_tiers')) {
      return { rows: [PRO_TIER] };
    }
    if (text.includes('FROM payments')) {
      return { rows: [{ '?column?': 1 }] };
    }
    if (text.includes('FROM user_subscriptions WHERE user_id')) {
      return { rows: [] };
    }
    if (text.includes('INSERT INTO user_subscriptions')) {
      return {
        rows: [
          {
            id: 'sub-new',
            user_id: 'session-user',
            tier_id: 'pro',
            subscription_mode: 'credits',
            status: 'active',
            credits_balance: 2000,
          },
        ],
      };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { POST } = await loadRoute();
  const response = await POST(
    await makeRequest('POST', token, null, { tier_id: 'pro' })
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    subscription: { tier_id: string; credits_balance: number };
  };
  assert.equal(body.subscription.tier_id, 'pro');
  assert.equal(body.subscription.credits_balance, 2000);
});

test("PATCH updates the session user's subscription, ignoring the header", async () => {
  useFakeDb((text) => {
    if (text.includes('FROM user_subscriptions WHERE user_id')) {
      return {
        rows: [
          {
            id: 'sub-1',
            user_id: 'session-user',
            tier_id: 'free',
            subscription_mode: 'credits',
          },
        ],
      };
    }
    if (text.includes('FROM user_subscriptions us')) {
      return {
        rows: [
          {
            id: 'sub-1',
            user_id: 'session-user',
            tier_id: 'free',
            subscription_mode: 'byok',
            name: 'Free',
            monthly_credits: 50,
          },
        ],
      };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { PATCH } = await loadRoute();
  const response = await PATCH(
    await makeRequest('PATCH', token, 'victim-user', {
      subscription_mode: 'byok',
    })
  );
  assert.equal(response.status, 200);

  const queries = recordedQueries();
  for (const q of queries) {
    assert.ok(
      !q.params.includes('victim-user'),
      'the victim id from the header must not reach the database'
    );
  }
  const lookup = queries.find((q) =>
    q.text.includes('FROM user_subscriptions WHERE user_id')
  );
  assert.ok(lookup);
  assert.ok(
    lookup.params.includes('session-user'),
    'the session user id should be used to look up the subscription'
  );
});

test('PATCH rejects a paid tier upgrade without a completed payment', async () => {
  useFakeDb((text) => {
    if (text.includes('FROM user_subscriptions WHERE user_id')) {
      return {
        rows: [
          {
            id: 'sub-1',
            user_id: 'session-user',
            tier_id: 'free',
            subscription_mode: 'credits',
          },
        ],
      };
    }
    if (text.includes('FROM subscription_tiers')) {
      return {
        rows: [{ monthly_credits: 2000, price_pence_monthly: 2999 }],
      };
    }
    if (text.includes('FROM payments')) {
      return { rows: [] };
    }
    return { rows: [] };
  });
  const token = await makeToken('session-user');
  const { PATCH } = await loadRoute();
  const response = await PATCH(
    await makeRequest('PATCH', token, null, {
      subscription_mode: 'credits',
      tier_id: 'pro',
    })
  );
  assert.equal(response.status, 402);
  const updates = recordedQueries().filter((q) =>
    q.text.includes('UPDATE user_subscriptions')
  );
  assert.equal(
    updates.length,
    0,
    'a paid tier must not be granted without a completed payment'
  );
});

test("DELETE cancels the session user's subscription, ignoring the header", async () => {
  useFakeDb(() => ({ rows: [] }));
  const token = await makeToken('session-user');
  const { DELETE } = await loadRoute();
  const response = await DELETE(
    await makeRequest('DELETE', token, 'victim-user')
  );
  assert.equal(response.status, 200);

  const update = recordedQueries().find((q) =>
    q.text.includes('UPDATE user_subscriptions')
  );
  assert.ok(update, 'expected an UPDATE of user_subscriptions');
  assert.ok(
    update.params.includes('session-user'),
    'the session user id should be used to cancel the subscription'
  );
  assert.ok(
    !update.params.includes('victim-user'),
    'the client-supplied x-user-id header must be ignored'
  );
});

test('rejects when there is no session cookie, even with an x-user-id header', async () => {
  useFakeDb(() => ({ rows: [] }));
  const { GET, POST, PATCH, DELETE } = await loadRoute();
  const getRequest = await makeRequest('GET', null, 'attacker-user');
  const postRequest = await makeRequest('POST', null, 'attacker-user', {
    tier_id: 'pro',
  });
  const patchRequest = await makeRequest('PATCH', null, 'attacker-user', {
    subscription_mode: 'byok',
  });
  const deleteRequest = await makeRequest('DELETE', null, 'attacker-user');

  assert.equal((await GET(getRequest)).status, 401);
  assert.equal((await POST(postRequest)).status, 401);
  assert.equal((await PATCH(patchRequest)).status, 401);
  assert.equal((await DELETE(deleteRequest)).status, 401);
  assert.equal(recordedQueries().length, 0, 'no query should run without a session');
});

test('rejects a forged or malformed token even with an x-user-id header', async () => {
  useFakeDb(() => ({ rows: [] }));
  const { GET } = await loadRoute();
  const response = await GET(
    await makeRequest('GET', 'not.a.signed.jwt', 'attacker-user')
  );
  assert.equal(response.status, 401);
  assert.equal(recordedQueries().length, 0, 'no query should run with a forged token');
});
