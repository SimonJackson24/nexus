// Resolve hook for src/app/api/github/files/route.test.ts.
//
// Same as tests/github-actions-hook.mjs (next/server mapped to the real
// module, 'pg' stubbed with a recording responder, '@/...' aliases resolved
// into src/, and '@/lib/auth/middleware' replaced by a stand-in whose
// requireAuth does NOT stamp the session identity onto request.headers),
// with one difference: '@/lib/github/api-service' is replaced by a recording
// stand-in so tests can assert which user id reached each GitHub API call
// without touching the network.
import { resolve as apiKeysResolve } from './api-keys-hook.mjs';

// Test-only stand-in for the GitHub API service: every call is pushed onto
// globalThis.__ghCalls so tests can assert which user id was used.
const GH_STUB =
  'function rec(name, args) {' +
  '  if (!globalThis.__ghCalls) globalThis.__ghCalls = [];' +
  '  globalThis.__ghCalls.push({ name, args });' +
  '}' +
  'export async function getGitHubAccessToken(userId) {' +
  '  rec("getGitHubAccessToken", [userId]);' +
  '  return "gh-token-for-" + userId;' +
  '}' +
  'export async function getRepoTree(owner, repo, accessToken, path) {' +
  '  rec("getRepoTree", [owner, repo, accessToken, path]);' +
  '  return [' +
  '    { path: "src", type: "tree" },' +
  '    { path: "README.md", type: "file", size: 12, sha: "abc123" },' +
  '    { path: "src/index.ts", type: "file", size: 34, sha: "def456" }' +
  '  ];' +
  '}' +
  'export async function getFileContent(owner, repo, path, accessToken) {' +
  '  rec("getFileContent", [owner, repo, path, accessToken]);' +
  '  return {' +
  '    type: "file",' +
  '    content: Buffer.from("hello from " + owner + "/" + repo).toString("base64"),' +
  '    sha: "abc123",' +
  '    size: 12' +
  '  };' +
  '}' +
  'export async function searchCode(queryText, owner, repo, accessToken) {' +
  '  rec("searchCode", [queryText, owner, repo, accessToken]);' +
  '  return [{' +
  '    path: "src/index.ts", sha: "def456", size: 34,' +
  '    html_url: "https://github.com/search/result",' +
  '    repository: { name: repo, full_name: owner + "/" + repo }' +
  '  }];' +
  '}';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@/lib/github/api-service') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent(GH_STUB),
      shortCircuit: true,
    };
  }
  return apiKeysResolve(specifier, context, nextResolve);
}
