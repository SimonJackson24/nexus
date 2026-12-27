// Resolve hook for src/lib/auth/index.test.ts.
//
// 1) 'next/headers' is resolved to the real module file (next/headers.js),
//    which loads in plain Node; its cookies() helper is only used inside
//    request handlers that these tests do not exercise.
// 2) 'bcrypt' is stubbed because its native binding is not built in the
//    test environment (the package ships unbuilt here and cannot be
//    compiled offline). The auth module only uses bcrypt inside functions
//    that these tests do not exercise; the tests target the module's
//    initialization (secret resolution), not password hashing.
// 3) 'pg' is stubbed because src/lib/db/index.ts imports pg's TypeScript
//    types (PoolClient, QueryResult, QueryResultRow) as value imports,
//    which plain Node cannot satisfy from the CommonJS pg package. The auth
//    tests never touch the database, so a stub exposing the same named
//    exports (failing closed if actually used) is enough.
// 4) Extensionless relative imports (e.g. '../db', '../config/secret') are
//    resolved to their .ts files, same as tests/ts-extension-hook.mjs, and
//    directory imports (e.g. '../db' -> src/lib/db/index.ts) are handled.
import { resolve as resolveTsExtension } from './ts-extension-hook.mjs';

// Test-only stand-in for the 'pg' package. Every method has a real body and
// fails closed if the database is actually reached, so a test that silently
// depended on the DB would error rather than pass.
const PG_STUB =
  'export class Pool {' +
  '  constructor(config) { this.config = config; this.listeners = []; }' +
  '  on(event, handler) { this.listeners.push([event, handler]); return this; }' +
  '  async query(text, params) { throw new Error("database is not available in tests"); }' +
  '  async connect() { throw new Error("database is not available in tests"); }' +
  '  async end() { this.listeners = []; return undefined; }' +
  '}' +
  'export class PoolClient {' +
  '  async query(text, params) { throw new Error("database is not available in tests"); }' +
  '  release() { return undefined; }' +
  '}' +
  'export class QueryResult {' +
  '  constructor(rows) { this.rows = Array.isArray(rows) ? rows : []; }' +
  '}' +
  'export class QueryResultRow {' +
  '  constructor(values) { this.values = values || {}; }' +
  '}';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'next/headers') {
    return nextResolve('next/headers.js', context);
  }
  if (specifier === 'bcrypt') {
    return {
      url:
        'data:text/javascript,' +
        encodeURIComponent(
          'export default { hash: async (password) => password, compare: async (password, hashed) => password === hashed };'
        ),
      shortCircuit: true,
    };
  }
  if (specifier === 'pg') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent(PG_STUB),
      shortCircuit: true,
    };
  }
  try {
    return await resolveTsExtension(specifier, context, nextResolve);
  } catch (error) {
    // Directory imports (e.g. '../db' -> src/lib/db/index.ts) throw
    // ERR_UNSUPPORTED_DIR_IMPORT, which ts-extension-hook does not catch.
    if (
      error &&
      error.code === 'ERR_UNSUPPORTED_DIR_IMPORT' &&
      specifier.startsWith('.') &&
      !specifier.endsWith('.ts')
    ) {
      return nextResolve(specifier + '/index.ts', context);
    }
    throw error;
  }
}
