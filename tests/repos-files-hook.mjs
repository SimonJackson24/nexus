// Resolve hook for src/app/api/github/repos/files/route.test.ts.
//
// Same as tests/github-files-hook.mjs (next/server mapped to the real
// module, 'pg' stubbed with a recording responder, '@/...' aliases resolved
// into src/, and '@/lib/auth/middleware' replaced by a stand-in whose
// requireAuth does NOT stamp the session identity onto request.headers),
// with one addition: this route imports BOTH GitHub modules, so
// '@/lib/github/api-service' (getGitHubAccessToken) and
// '@/lib/github/extended-api' (createOrUpdateFile) are each replaced by a
// recording stand-in pushing onto globalThis.__ghCalls, so tests can assert
// which user id reached each GitHub API call without touching the network.
import { resolve as apiKeysResolve } from './api-keys-hook.mjs';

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
  '}';

// Test-only stand-in for the GitHub extended API: every call is pushed onto
// globalThis.__ghCalls so tests can assert which user id was used.
const EXTENDED_API_STUB =
  'function rec(name, args) {' +
  '  if (!globalThis.__ghCalls) globalThis.__ghCalls = [];' +
  '  globalThis.__ghCalls.push({ name, args });' +
  '}' +
  'export async function createOrUpdateFile(userId, owner, repo, path, options) {' +
  '  rec("createOrUpdateFile", [userId, owner, repo, path, options]);' +
  '  return { sha: "sha-new", content: { path, sha: "sha-new" } };' +
  '}';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@/lib/github/api-service') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent(API_SERVICE_STUB),
      shortCircuit: true,
    };
  }
  if (specifier === '@/lib/github/extended-api') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent(EXTENDED_API_STUB),
      shortCircuit: true,
    };
  }
  return apiKeysResolve(specifier, context, nextResolve);
}
