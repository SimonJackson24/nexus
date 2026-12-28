import { NextResponse } from 'next/server';

// Handle auth callback - redirect to app with success
export async function GET(request: Request) {
  const requestUrl = new URL(request.url);
  const next = requestUrl.searchParams.get('next') || '/app';

  // With our new auth system, we don't use OAuth callbacks from Supabase
  // This route is a placeholder for future OAuth providers
  //
  // Open-redirect guard: only allow same-origin relative paths. Reject
  // absolute URLs ('https://evil.example'), protocol-relative values
  // ('//evil.example') and backslash tricks ('/\\evil.example'), which the
  // URL parser would otherwise resolve to an attacker-controlled host.
  // Anything unsafe falls back to the default '/app'.
  const isRelative = next.startsWith('/') && !next.startsWith('//');
  const target = new URL(next, request.url);
  const safeNext =
    isRelative && target.origin === requestUrl.origin
      ? target.pathname + target.search + target.hash
      : '/app';

  return NextResponse.redirect(new URL(safeNext, request.url));
}
