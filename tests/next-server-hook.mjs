// Resolve hook for src/app/api/auth/callback/route.test.ts.
//
// 'next/server' is resolved to the real module file (next/server.js), which
// loads in plain Node; the route only uses NextResponse.redirect, which
// works without a running server.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'next/server') {
    return nextResolve('next/server.js', context);
  }
  return nextResolve(specifier, context, nextResolve);
}
