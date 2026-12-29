// Resolve hook for src/app/api/github/repos/route.test.ts.
//
// Same as tests/repos-files-hook.mjs (next/server mapped to the real
// module, 'pg' stubbed with a recording responder, '@/...' aliases resolved
// into src/, '@/lib/auth/middleware' replaced by a stand-in whose requireAuth
// does NOT stamp the session identity onto request.headers, and
// '@/lib/github/extended-api' replaced by a recording stand-in), with one
// change: this route imports getGitHubAccessToken AND syncUserRepos from
// '@/lib/github/api-service', so that module is replaced by a stand-in
// exporting both, each pushing onto globalThis.__ghCalls so tests can assert
// which user id reached each call without touching the network.
import { resolve as reposFilesResolve } from './repos-files-hook.mjs';

// Test-only stand-in for the GitHub API service: every call is pushed onto
// globalThis.__ghCalls so tests can assert which user id was used.
const API_SERVICE_STUB =
  'function rec(name, args) {' +
  '  if (!globalThis.__ghCalls) globalThis.__ghCalls = [];' +
  '  globalThis.__ghCalls.push({ name, args });' +
  '}' +
  'export async function getGitHubAccessToken(userId) {' +
  '  rec("getGitHubAccessToken", [userId]);' +
  '  return "gh-token-for-" + userId;' +
  '}' +
  'export async function syncUserRepos(userId, connectionId) {' +
  '  rec("syncUserRepos", [userId, connectionId]);' +
  '  return { synced: 0 };' +
  '}';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@/lib/github/api-service') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent(API_SERVICE_STUB),
      shortCircuit: true,
    };
  }
  return reposFilesResolve(specifier, context, nextResolve);
}
