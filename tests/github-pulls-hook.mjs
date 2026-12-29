// Resolve hook for src/app/api/github/pulls/route.test.ts.
//
// Same as tests/github-actions-hook.mjs (next/server mapped to the real
// module, 'pg' stubbed with a recording responder, '@/...' aliases resolved
// into src/, and '@/lib/auth/middleware' replaced by a stand-in whose
// requireAuth does NOT stamp the session identity onto request.headers),
// with one addition: '@/lib/github/extended-api' is replaced by a recording
// stand-in for the pull-request functions so tests can assert which user id
// reached each GitHub API call without touching the network.
import { resolve as apiKeysResolve } from './api-keys-hook.mjs';

// Test-only stand-in for the GitHub extended API: every call is pushed onto
// globalThis.__ghCalls so tests can assert which user id was used.
const GH_STUB =
  'function rec(name, args) {' +
  '  if (!globalThis.__ghCalls) globalThis.__ghCalls = [];' +
  '  globalThis.__ghCalls.push({ name, args });' +
  '}' +
  'const PR = {' +
  '  id: 101, number: 7, title: "Fix bug", body: "b",' +
  '  state: "open", draft: false, mergeable: true,' +
  '  head: { ref: "feature", sha: "abc123" },' +
  '  base: { ref: "main", sha: "def456" },' +
  '  user: { login: "pr-author" },' +
  '  created_at: "2024-01-01T00:00:00Z",' +
  '  updated_at: "2024-01-02T00:00:00Z",' +
  '  merged_at: null, closed_at: null,' +
  '  html_url: "https://github.test/owner/name/pull/7"' +
  '};' +
  'export async function listPRs(userId, owner, repo, options) {' +
  '  rec("listPRs", [userId, owner, repo, options]);' +
  '  return [PR];' +
  '}' +
  'export async function getPR(userId, owner, repo, prNumber) {' +
  '  rec("getPR", [userId, owner, repo, prNumber]);' +
  '  return PR;' +
  '}' +
  'export async function createPR(userId, owner, repo, data) {' +
  '  rec("createPR", [userId, owner, repo, data]);' +
  '  return PR;' +
  '}' +
  'export async function listPRReviewComments(userId, owner, repo, prNumber) {' +
  '  rec("listPRReviewComments", [userId, owner, repo, prNumber]);' +
  '  return [{ id: 11, body: "nit", user: { login: "reviewer" },' +
  '    created_at: "2024-01-03T00:00:00Z",' +
  '    html_url: "https://github.test/comment/11" }];' +
  '}' +
  'export async function createPRReviewComment(userId, owner, repo, prNumber,' +
  '  comment, commitId, path, line) {' +
  '  rec("createPRReviewComment", [userId, owner, repo, prNumber,' +
  '    comment, commitId, path, line]);' +
  '  return { id: 12, body: comment,' +
  '    created_at: "2024-01-04T00:00:00Z",' +
  '    html_url: "https://github.test/comment/12" };' +
  '}';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@/lib/github/extended-api') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent(GH_STUB),
      shortCircuit: true,
    };
  }
  return apiKeysResolve(specifier, context, nextResolve);
}
