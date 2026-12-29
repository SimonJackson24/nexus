// Resolve hook for src/app/api/github/code/route.test.ts.
//
// Same as tests/github-actions-hook.mjs (next/server mapped to the real
// module, 'pg' stubbed with a recording responder, '@/...' aliases resolved
// into src/, and '@/lib/auth/middleware' replaced by a stand-in whose
// requireAuth does NOT stamp the session identity onto request.headers),
// with one difference: '@/lib/github/extended-api' is replaced by a
// recording stand-in exposing the functions the code route uses
// (listBranches, getBranch, createBranch, createOrUpdateFile, deleteFile,
// createPR) so tests can assert which user id reached each GitHub API call
// without touching the network.
import { resolve as apiKeysResolve } from './api-keys-hook.mjs';

// Test-only stand-in for the GitHub extended API: every call is pushed onto
// globalThis.__ghCalls so tests can assert which user id was used.
const GH_STUB =
  'function rec(name, args) {' +
  '  if (!globalThis.__ghCalls) globalThis.__ghCalls = [];' +
  '  globalThis.__ghCalls.push({ name, args });' +
  '}' +
  'export async function listBranches(userId, owner, repo) {' +
  '  rec("listBranches", [userId, owner, repo]);' +
  '  return [{ name: "main", commit: { sha: "sha-main" }, protected: true }];' +
  '}' +
  'export async function getBranch(userId, owner, repo, branch) {' +
  '  rec("getBranch", [userId, owner, repo, branch]);' +
  '  return { name: branch, commit: { sha: "sha-" + branch }, protected: false };' +
  '}' +
  'export async function createBranch(userId, owner, repo, branch, sha) {' +
  '  rec("createBranch", [userId, owner, repo, branch, sha]);' +
  '  return true;' +
  '}' +
  'export async function createOrUpdateFile(userId, owner, repo, path, options) {' +
  '  rec("createOrUpdateFile", [userId, owner, repo, path, options]);' +
  '  return { sha: "sha-new" };' +
  '}' +
  'export async function deleteFile(userId, owner, repo, path, sha, message, branch) {' +
  '  rec("deleteFile", [userId, owner, repo, path, sha, message, branch]);' +
  '  return true;' +
  '}' +
  'export async function createPR(userId, owner, repo, pr) {' +
  '  rec("createPR", [userId, owner, repo, pr]);' +
  '  return { number: 1, title: pr.title, html_url: "https://example.com/pr/1" };' +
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
