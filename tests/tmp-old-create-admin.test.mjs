// Witness test for the security hole that was closed in
// src/app/api/install/create-admin/route.ts.
//
// tmp-old-create-admin.ts is a copy of that route as it was before the fix.
// This test pins the old behaviour: an anonymous caller with no session
// cookie got an administrator account, and the handler never even looked at
// the users table to see whether an admin already existed. The fixed route is
// covered by src/app/api/install/create-admin/route.test.ts, which asserts the
// same anonymous request is now rejected with 401 once an admin exists.
//
// Loaded with Node's built-in type stripping; tests/install-create-admin-hook.mjs
// maps 'next/server' to the real module, stubs 'pg' (recording every query) and
// 'bcrypt', and resolves the '@/...' aliases.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
register('./install-create-admin-hook.mjs', import.meta.url);

// The auth module resolves NEXUS_SECRET_KEY at import time and fails closed.
process.env.NEXUS_SECRET_KEY = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';

// The route reads its database settings from a config file.
const configPath = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-old-create-admin-')),
  '.env'
);
fs.writeFileSync(
  configPath,
  [
    'DATABASE_HOST=db.example.com',
    'DATABASE_PORT=5432',
    'DATABASE_NAME=nexus',
    'DATABASE_USER=nexus',
    'DATABASE_PASSWORD=secret',
    '',
  ].join('\n'),
  'utf8'
);
process.env.NEXUS_CONFIG_PATH = configPath;

const routeUrl = pathToFileURL(path.join(here, 'tmp-old-create-admin.ts')).href;

function useFakeDb(adminExists) {
  globalThis.__pgQueries = [];
  globalThis.__pgResponder = (text) => {
    if (text.includes('is_admin = TRUE')) {
      return { rows: adminExists ? [{ id: 'existing-admin' }] : [] };
    }
    if (text.includes('INSERT INTO users')) {
      return {
        rows: [
          {
            id: 'new-admin',
            email: 'admin@example.com',
            display_name: 'Admin',
            is_admin: true,
          },
        ],
      };
    }
    return { rows: [] };
  };
}

function recordedQueries() {
  return globalThis.__pgQueries;
}

test('the pre-fix route minted an admin for an anonymous caller', async () => {
  // An admin already exists, which the fixed route treats as "no longer the
  // first run" and rejects an anonymous caller for.
  useFakeDb(true);

  const { NextRequest } = await import('next/server.js');
  const { POST } = await import(routeUrl);

  const request = new NextRequest('http://localhost/api/install/create-admin', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'Admin@Example.com',
      password: 'adminpassword123',
      displayName: 'Admin',
    }),
  });

  const response = await POST(request);
  assert.equal(response.status, 200, 'the old route accepted any caller');

  const inserts = recordedQueries().filter((q) =>
    q.text.includes('INSERT INTO users')
  );
  assert.equal(inserts.length, 1);
  assert.deepEqual(inserts[0].params?.slice(0, 2), [
    'admin@example.com',
    'adminpassword123',
  ]);

  // It never checked whether an administrator already existed.
  const checks = recordedQueries().filter((q) =>
    q.text.includes('is_admin = TRUE')
  );
  assert.equal(checks.length, 0, 'the old route had no first-run lock');
});
