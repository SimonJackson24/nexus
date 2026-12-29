// Resolve hook for src/app/api/github/actions/route.test.ts.
//
// Same as tests/api-keys-hook.mjs (next/server mapped to the real module,
// 'pg' stubbed with a recording responder, '@/...' aliases resolved into
// src/, and '@/lib/auth/middleware' replaced by a stand-in whose requireAuth
// does NOT stamp the session identity onto request.headers), with one
// addition: '@/lib/github/extended-api' is replaced by a recording stand-in
// so tests can assert which user id reached each GitHub API call without
// touching the network.
import { resolve as apiKeysResolve } from './api-keys-hook.mjs';

// Test-only stand-in for the GitHub extended API: every call is pushed onto
// globalThis.__ghCalls so tests can assert which user id was used.
const GH_STUB =
  'function rec(name, args) {' +
  '  if (!globalThis.__ghCalls) globalThis.__ghCalls = [];' +
  '  globalThis.__ghCalls.push({ name, args });' +
  '}' +
  'export async function listWorkflows(userId, owner, repo) {' +
  '  rec("listWorkflows", [userId, owner, repo]);' +
  '  return [{ id: 1, name: "CI", path: ".github/workflows/ci.yml",' +
  '    state: "active", created_at: "2024-01-01T00:00:00Z",' +
  '    updated_at: "2024-01-01T00:00:00Z" }];' +
  '}' +
  'export async function listWorkflowRuns(userId, owner, repo, options) {' +
  '  rec("listWorkflowRuns", [userId, owner, repo, options]);' +
  '  return [];' +
  '}' +
  'export async function triggerWorkflow(userId, owner, repo, workflowId, ref, inputs) {' +
  '  rec("triggerWorkflow", [userId, owner, repo, workflowId, ref, inputs]);' +
  '  return true;' +
  '}' +
  'export async function cancelWorkflowRun(userId, owner, repo, runId) {' +
  '  rec("cancelWorkflowRun", [userId, owner, repo, runId]);' +
  '  return true;' +
  '}' +
  'export async function rerunWorkflow(userId, owner, repo, runId) {' +
  '  rec("rerunWorkflow", [userId, owner, repo, runId]);' +
  '  return true;' +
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
