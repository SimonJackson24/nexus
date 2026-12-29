// Resolve hook for src/app/api/github/callback/route.test.ts.
//
// Same as tests/github-actions-hook.mjs (next/server mapped to the real
// module, 'pg' stubbed with a recording responder, '@/...' aliases resolved
// into src/, and '@/lib/auth/middleware' replaced by a stand-in whose
// requireAuth does NOT stamp the session identity onto request.headers),
// with one addition: '@/lib/github/api-service' is replaced by a recording
// stand-in so tests can assert the GitHub user lookup ran without touching
// the network.
import { resolve as actionsResolve } from './github-actions-hook.mjs';

// Test-only stand-in for the GitHub API service: every getGitHubUser call is
// pushed onto globalThis.__ghUserCalls so tests can assert the flow ran, and
// a fixed GitHub user is returned.
const API_SERVICE_STUB =
  'export async function getGitHubUser(accessToken) {' +
  '  if (!globalThis.__ghUserCalls) globalThis.__ghUserCalls = [];' +
  '  globalThis.__ghUserCalls.push(accessToken);' +
  '  return { id: 42, login: "octocat", avatar_url: "https://example.com/a.png" };' +
  '}';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@/lib/github/api-service') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent(API_SERVICE_STUB),
      shortCircuit: true,
    };
  }
  return actionsResolve(specifier, context, nextResolve);
}
