// Resolve hook for src/app/api/github/repos/create/route.test.ts.
//
// Same as tests/github-files-hook.mjs (next/server mapped to the real
// module, 'pg' stubbed with a recording responder, '@/...' aliases resolved
// into src/, and '@/lib/auth/middleware' replaced by a stand-in whose
// requireAuth does NOT stamp the session identity onto request.headers),
// with one difference: '@/lib/github/create-repo' is replaced by a recording
// stand-in so tests can assert which user id reached createRepository and
// commitInitialFiles without touching the network or the database.
import { resolve as apiKeysResolve } from './api-keys-hook.mjs';

// Test-only stand-in for the repository creation helpers: every call is
// pushed onto globalThis.__repoCalls so tests can assert which user id was
// used.
const CREATE_REPO_STUB =
  'function rec(name, args) {' +
  '  if (!globalThis.__repoCalls) globalThis.__repoCalls = [];' +
  '  globalThis.__repoCalls.push({ name, args });' +
  '}' +
  'export async function createRepository(userId, name, description, isPrivate, initializeWithReadme) {' +
  '  rec("createRepository", [userId, name, description, isPrivate, initializeWithReadme]);' +
  '  return {' +
  '    success: true,' +
  '    repo: { id: 1, name, full_name: userId + "/" + name, private: isPrivate }' +
  '  };' +
  '}' +
  'export async function commitInitialFiles(userId, owner, repo, files) {' +
  '  rec("commitInitialFiles", [userId, owner, repo, files]);' +
  '  return { success: true };' +
  '}';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@/lib/github/create-repo') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent(CREATE_REPO_STUB),
      shortCircuit: true,
    };
  }
  return apiKeysResolve(specifier, context, nextResolve);
}
