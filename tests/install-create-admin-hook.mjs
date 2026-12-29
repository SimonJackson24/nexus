// Resolve hook for src/app/api/install/create-admin/route.test.ts.
//
// 1) 'next/server' is resolved to the real module file (next/server.js),
//    which loads in plain Node; the route uses NextResponse and the test
//    constructs a NextRequest, both of which work without a server.
// 2) 'pg' is stubbed with a recording stand-in. Unlike the change-password
//    stub this Pool supports connect(), because the route now runs its
//    existence check and its insert in one transaction on a client. Every
//    query (pool or client) is pushed onto globalThis.__pgQueries and
//    answered by globalThis.__pgResponder when the test sets one; without a
//    responder it fails closed. Every Pool configuration is pushed onto
//    globalThis.__pgPoolConfigs when the test sets one, so a test can assert
//    which address the route dialled.
// 3) '@/...' path aliases (tsconfig paths) are resolved to the project's
//    src/ directory, trying '<alias>.ts' then '<alias>/index.ts'.
// 4) Everything else ('next/headers', 'bcrypt', extensionless relative
//    imports, directory imports) is delegated to tests/auth-module-hook.mjs.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve as authResolve } from './auth-module-hook.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.join(here, '..', 'src');

// Test-only stand-in for the 'pg' package that records queries.
const PG_STUB =
  'function record(text, params) {' +
  '  if (!globalThis.__pgQueries) globalThis.__pgQueries = [];' +
  '  globalThis.__pgQueries.push({ text, params });' +
  '  if (typeof globalThis.__pgResponder === "function") {' +
  '    return globalThis.__pgResponder(text, params);' +
  '  }' +
  '  throw new Error("database is not available in tests");' +
  '}' +
  'export class Pool {' +
  '  constructor(config) {' +
  '    this.config = config;' +
  '    if (globalThis.__pgPoolConfigs) globalThis.__pgPoolConfigs.push(config);' +
  '  }' +
  '  on() { return this; }' +
  '  async query(text, params) { return record(text, params); }' +
  '  async connect() { return new PoolClient(); }' +
  '  async end() { return undefined; }' +
  '}' +
  'export class PoolClient {' +
  '  constructor() { this.released = false; }' +
  '  async query(text, params) { return record(text, params); }' +
  '  release() { this.released = true; return undefined; }' +
  '}' +
  'export class QueryResult {' +
  '  constructor(rows) { this.rows = Array.isArray(rows) ? rows : []; }' +
  '}' +
  'export class QueryResultRow {' +
  '  constructor(values) { this.values = values || {}; }' +
  '}';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'next/server') {
    return nextResolve('next/server.js', context);
  }
  if (specifier === 'pg') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent(PG_STUB),
      shortCircuit: true,
    };
  }
  if (specifier.startsWith('@/')) {
    const base = path.join(srcRoot, ...specifier.slice(2).split('/'));
    for (const candidate of [base + '.ts', path.join(base, 'index.ts')]) {
      if (fs.existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
  }
  return authResolve(specifier, context, nextResolve);
}
