// Tests for the auth callback redirect (src/app/api/auth/callback/route.ts).
// The `next` query parameter must not allow open redirects: absolute URLs,
// protocol-relative values and backslash tricks must fall back to '/app',
// while ordinary relative paths are preserved.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/next-server-hook.mjs maps 'next/server' to the real
// next/server.js module, which loads in plain Node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../../tests/next-server-hook.mjs', import.meta.url);

const routeUrl = pathToFileURL(path.join(here, 'route.ts')).href;

// Each import uses a distinct query string so the module is evaluated fresh.
let importCounter = 0;
function loadRoute(): Promise<{ GET: (request: Request) => Promise<Response> }> {
  importCounter += 1;
  return import(`${routeUrl}?case=${importCounter}`);
}

const BASE = 'https://app.example/api/auth/callback';

async function redirectLocation(next: string | null): Promise<string> {
  const { GET } = await loadRoute();
  const url = next === null ? BASE : `${BASE}?next=${encodeURIComponent(next)}`;
  const response = await GET(new Request(url));
  const location = response.headers.get('location');
  assert.ok(location, 'response should have a Location header');
  return location;
}

test('relative next is preserved', async () => {
  const location = await redirectLocation('/dashboard');
  assert.equal(location, 'https://app.example/dashboard');
});

test('relative next keeps query and hash', async () => {
  const location = await redirectLocation('/dashboard?tab=1#top');
  assert.equal(location, 'https://app.example/dashboard?tab=1#top');
});

test('missing next defaults to /app', async () => {
  const location = await redirectLocation(null);
  assert.equal(location, 'https://app.example/app');
});

test('absolute next falls back to /app', async () => {
  const location = await redirectLocation('https://evil.example/x');
  assert.equal(location, 'https://app.example/app');
});

test('protocol-relative next falls back to /app', async () => {
  const location = await redirectLocation('//evil.example/x');
  assert.equal(location, 'https://app.example/app');
});

test('backslash trick falls back to /app', async () => {
  const location = await redirectLocation('/\\evil.example/x');
  assert.equal(location, 'https://app.example/app');
});

test('scheme-relative with different scheme falls back to /app', async () => {
  const location = await redirectLocation('javascript:alert(1)//');
  assert.equal(location, 'https://app.example/app');
});
