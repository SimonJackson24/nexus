// Resolve hook for src/app/api/billing/api-keys/route.test.ts.
//
// Same as tests/change-password-hook.mjs (next/server mapped to the real
// module, 'pg' stubbed with a recording responder, '@/...' aliases resolved
// into src/), with one addition: '@/lib/auth/middleware' is replaced by a
// stand-in whose requireAuth only checks the session and does NOT stamp the
// verified identity onto request.headers. That isolates the route's own
// contract: the handler must take the acting user id from the verified
// session (getSession), not from the client-supplied x-user-id header, even
// when the middleware does not overwrite the header for it.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve as changePasswordResolve } from './change-password-hook.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.join(here, '..', 'src');

// Test-only stand-in for the auth middleware: requireAuth verifies the
// session cookie but leaves request.headers untouched.
const MIDDLEWARE_STUB =
  "import { NextResponse } from 'next/server';" +
  "import { getSession } from '" +
  pathToFileURL(path.join(srcRoot, 'lib', 'auth', 'middleware.ts')).href +
  "';" +
  'export { getSession };' +
  'export async function requireAuth(request) {' +
  '  const session = await getSession(request);' +
  '  if (!session) {' +
  "    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });" +
  '  }' +
  '  return null;' +
  '}';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@/lib/auth/middleware') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent(MIDDLEWARE_STUB),
      shortCircuit: true,
    };
  }
  if (specifier === 'next/server') {
    // The middleware stub is a data: URL module, and bare specifiers cannot
    // be resolved from a data: parent. Resolve 'next/server' against a file
    // inside tests/ instead, then map it to the real module as the
    // change-password hook does.
    return nextResolve('next/server.js', {
      ...context,
      parentURL: pathToFileURL(path.join(here, 'api-keys-hook.mjs')).href,
    });
  }
  return changePasswordResolve(specifier, context, nextResolve);
}
