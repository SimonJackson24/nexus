// Verifies the middleware side effect that the api-keys security fix no
// longer depends on: requireAuth in src/lib/auth/middleware.ts overwrites
// the client-supplied x-user-id header with the verified session identity
// before returning null. Run with: node tests/tmp-header-check.mjs
// (exits non-zero if the stamping behavior ever regresses).
process.env.NEXUS_SECRET_KEY = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
import { register } from 'node:module';
import assert from 'node:assert/strict';
register('./change-password-hook.mjs', import.meta.url);
const { NextRequest } = await import('next/server.js');
const auth = await import('../src/lib/auth/index.ts');
const { requireAuth } = await import('../src/lib/auth/middleware.ts');
const token = await auth.createToken({ userId: 'session-user', email: 'a@b.c', isAdmin: false });
const req = new NextRequest('http://localhost/x', {
  headers: { cookie: 'nexus_token=' + token, 'x-user-id': 'attacker-user' },
});
const r = await requireAuth(req);
assert.equal(r, null, 'requireAuth must return null for a valid session');
assert.equal(
  req.headers.get('x-user-id'),
  'session-user',
  'requireAuth must stamp the session user id over the client header'
);
console.log('ok: requireAuth stamps the verified session identity onto request headers');
