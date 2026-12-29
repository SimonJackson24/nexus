// Resolve hook for src/app/api/github/issues/route.test.ts.
//
// Same as tests/github-actions-hook.mjs (next/server mapped to the real
// module, 'pg' stubbed, '@/...' aliases resolved into src/,
// '@/lib/auth/middleware' replaced by a stand-in whose requireAuth does NOT
// stamp the session identity onto request.headers), with one addition:
// '@/lib/github/extended-api' is replaced by a recording stand-in for the
// issue functions so tests can assert which user id reached each GitHub API
// call without touching the network.
import { resolve as actionsResolve } from './github-actions-hook.mjs';

// Test-only stand-in for the GitHub extended API: every call is pushed onto
// globalThis.__ghCalls so tests can assert which user id was used.
const GH_STUB =
  'function rec(name, args) {' +
  '  if (!globalThis.__ghCalls) globalThis.__ghCalls = [];' +
  '  globalThis.__ghCalls.push({ name, args });' +
  '}' +
  'export async function listIssues(userId, owner, repo, options) {' +
  '  rec("listIssues", [userId, owner, repo, options]);' +
  '  return [{ id: 1, number: 1, title: "Bug", body: "b", state: "open",' +
  '    labels: [{ name: "bug" }], assignees: [{ login: "someone" }],' +
  '    user: { login: "someone" }, created_at: "2024-01-01T00:00:00Z",' +
  '    updated_at: "2024-01-01T00:00:00Z", html_url: "http://x/1" }];' +
  '}' +
  'export async function getIssue(userId, owner, repo, number) {' +
  '  rec("getIssue", [userId, owner, repo, number]);' +
  '  return { id: 1, number, title: "Bug", body: "b", state: "open",' +
  '    labels: [], user: { login: "someone" }, created_at: "2024-01-01T00:00:00Z",' +
  '    updated_at: "2024-01-01T00:00:00Z", closed_at: null,' +
  '    html_url: "http://x/1" };' +
  '}' +
  'export async function createIssue(userId, owner, repo, params) {' +
  '  rec("createIssue", [userId, owner, repo, params]);' +
  '  return { id: 2, number: 2, title: params.title, html_url: "http://x/2" };' +
  '}' +
  'export async function updateIssue(userId, owner, repo, number, params) {' +
  '  rec("updateIssue", [userId, owner, repo, number, params]);' +
  '  return { number, state: params.state || "open", title: params.title || "Bug" };' +
  '}' +
  'export async function listIssueComments(userId, owner, repo, number) {' +
  '  rec("listIssueComments", [userId, owner, repo, number]);' +
  '  return [];' +
  '}' +
  'export async function createIssueComment(userId, owner, repo, number, body) {' +
  '  rec("createIssueComment", [userId, owner, repo, number, body]);' +
  '  return { id: 3, body, created_at: "2024-01-02T00:00:00Z",' +
  '    html_url: "http://x/3" };' +
  '}';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@/lib/github/extended-api') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent(GH_STUB),
      shortCircuit: true,
    };
  }
  return actionsResolve(specifier, context, nextResolve);
}
