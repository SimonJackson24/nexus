// Tests for the install save-config route
// (src/app/api/install/save-config/route.ts).
//
// The route writes the application's configuration (database credentials,
// NEXUS_SECRET_KEY, API keys) to the .env file, so it must not be open to
// anyone. While the install is incomplete (no config file, or a config file
// but no admin yet) it is the one-time install step, but the anonymous path
// is gated behind the one-time install token generated at startup
// (src/lib/install-token.ts): an anonymous caller without a valid, unused
// token must be rejected. Once an admin exists, only a caller with a
// verified admin session may overwrite the configuration.
//
// The route also interpolates user-supplied values into the .env content,
// so a value containing a newline must be rejected instead of injecting
// additional environment variables, and values that are not safe unquoted
// must be quoted.
//
// The route is TypeScript, so it is loaded with Node's built-in type
// stripping; tests/install-create-admin-hook.mjs maps 'next/server' to the
// real module, stubs 'pg' (recording every query) and 'bcrypt', and
// resolves the '@/...' aliases.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
register('../../../../../tests/install-create-admin-hook.mjs', import.meta.url);

// The auth module resolves NEXUS_SECRET_KEY at import time and fails closed.
const SECRET = 'x7Qm2Rz9Lp4Wv8Nc1Ty6Hb3Kd5Sf0AjU';
process.env.NEXUS_SECRET_KEY = SECRET;

const routeUrl = pathToFileURL(path.join(here, 'route.ts')).href;
const authUrl = pathToFileURL(
  path.join(here, '..', '..', '..', '..', 'lib', 'auth', 'index.ts')
).href;
const installTokenUrl = pathToFileURL(
  path.join(here, '..', '..', '..', '..', 'lib', 'install-token.ts')
).href;

// The one-time install token generated at startup. The route module and this
// direct import share one module instance (the resolve hook maps
// '@/lib/install-token' to the same file), so the token the test presents is
// the token the route verifies.
async function getInstallToken(): Promise<string> {
  const mod = (await import(installTokenUrl)) as {
    getInstallToken: () => string;
  };
  return mod.getInstallToken();
}

let importCounter = 0;
function loadRoute(): Promise<{
  POST: (request: unknown) => Promise<Response>;
}> {
  importCounter += 1;
  return import(`${routeUrl}?case=${importCounter}`);
}

async function makeToken(isAdmin: boolean): Promise<string> {
  const auth = (await import(authUrl)) as {
    createToken: (payload: {
      userId: string;
      email: string;
      isAdmin: boolean;
    }) => Promise<string>;
  };
  return auth.createToken({
    userId: isAdmin ? 'admin-user' : 'plain-user',
    email: `${isAdmin ? 'admin' : 'plain'}@example.com`,
    isAdmin,
  });
}

// Answer the queries the route makes. `adminExists` decides what the
// is_admin existence check returns.
function useFakeDb(adminExists: boolean): void {
  (globalThis as Record<string, unknown>).__pgQueries = [];
  (
    globalThis as Record<string, unknown>
  ).__pgResponder = (text: string) => {
    if (text.includes('is_admin = TRUE')) {
      return { rows: adminExists ? [{ id: 'existing-admin' }] : [] };
    }
    return { rows: [] };
  };
}

// Put the process in a fresh install directory. The route writes to
// process.cwd()/.env and the install-state check reads the same file, so
// chdir isolates every test. `existingEnv` is the content of a pre-existing
// .env file, or null for a first run with no configuration at all.
function freshInstallDir(existingEnv: string | null): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-save-config-'));
  if (existingEnv !== null) {
    fs.writeFileSync(path.join(dir, '.env'), existingEnv, 'utf8');
  }
  delete process.env.NEXUS_CONFIG_PATH;
  process.chdir(dir);
  return dir;
}

function configBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    database: {
      host: 'db.example.com',
      port: '5432',
      name: 'nexus',
      user: 'nexus',
      password: 'secret',
    },
    ai: {},
    redis: {},
    github: {},
    email: {},
    branding: {},
    features: {},
    nexusSecret: SECRET,
    ...overrides,
  };
}

async function postRequest(
  token: string | null,
  body: Record<string, unknown>,
  installToken?: string | null
): Promise<unknown> {
  const { NextRequest } = (await import('next/server.js')) as {
    NextRequest: new (
      input: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string }
    ) => unknown;
  };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.cookie = `nexus_token=${token}`;
  // A client-supplied header must not substitute for a session.
  headers['x-user-admin'] = 'true';
  // The one-time install token for the anonymous install path.
  if (installToken) headers['x-install-token'] = installToken;
  return new NextRequest('http://localhost/api/install/save-config', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function readEnvFile(dir: string): string {
  return fs.readFileSync(path.join(dir, '.env'), 'utf8');
}

test('first run: an anonymous caller with the install token may write the config (install wizard)', async () => {
  const dir = freshInstallDir(null);
  useFakeDb(false);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(null, configBody(), await getInstallToken())
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean };
  assert.equal(body.success, true);

  const written = readEnvFile(dir);
  assert.match(written, /^DATABASE_HOST=db\.example\.com$/m);
  assert.match(written, /^DATABASE_PASSWORD=secret$/m);
  assert.match(written, new RegExp(`^NEXUS_SECRET_KEY=${SECRET}$`, 'm'));
});

test('rejects an anonymous caller once an admin exists', async () => {
  const dir = freshInstallDir('SENTINEL=true\n');
  useFakeDb(true);
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(null, configBody()));
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /authentication required/i);

  // The existing configuration must not have been overwritten.
  assert.equal(readEnvFile(dir), 'SENTINEL=true\n');
});

test('rejects a forged token once an admin exists', async () => {
  freshInstallDir('SENTINEL=true\n');
  useFakeDb(true);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest('not.a.signed.jwt', configBody())
  );
  assert.equal(response.status, 401);
});

test('rejects a signed-in non-admin once an admin exists', async () => {
  const dir = freshInstallDir('SENTINEL=true\n');
  useFakeDb(true);
  const token = await makeToken(false);
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(token, configBody()));
  assert.equal(response.status, 403);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /admin access required/i);

  assert.equal(readEnvFile(dir), 'SENTINEL=true\n');
});

test('lets a verified admin session overwrite the config', async () => {
  const dir = freshInstallDir('SENTINEL=true\n');
  useFakeDb(true);
  const token = await makeToken(true);
  const { POST } = await loadRoute();
  const response = await POST(await postRequest(token, configBody()));
  assert.equal(response.status, 200);
  const body = (await response.json()) as { success: boolean };
  assert.equal(body.success, true);
  assert.match(readEnvFile(dir), /^DATABASE_HOST=db\.example\.com$/m);
});

test('allows an anonymous caller with the install token to finish a partial install (config but no admin)', async () => {
  const dir = freshInstallDir(
    ['DATABASE_HOST=db.example.com', 'DATABASE_PORT=5432', ''].join('\n')
  );
  useFakeDb(false);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(null, configBody(), await getInstallToken())
  );
  assert.equal(response.status, 200);
  assert.match(readEnvFile(dir), /^DATABASE_HOST=db\.example\.com$/m);
});

test('rejects an anonymous caller without an install token on first run', async () => {
  const dir = freshInstallDir(null);
  useFakeDb(false);
  const { POST } = await loadRoute();
  // Mere absence of a configuration file is not enough: the anonymous
  // install path is gated behind the one-time install token.
  const response = await POST(await postRequest(null, configBody()));
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /install token/i);
  // Nothing was written.
  assert.equal(fs.existsSync(path.join(dir, '.env')), false);
});

test('rejects an anonymous caller without an install token when no admin exists yet', async () => {
  const dir = freshInstallDir(
    ['DATABASE_HOST=db.example.com', 'DATABASE_PORT=5432', ''].join('\n')
  );
  useFakeDb(false);
  const { POST } = await loadRoute();
  // A pre-admin caller must not be able to plant a NEXUS_SECRET_KEY of
  // their choosing and later forge admin sessions.
  const response = await POST(await postRequest(null, configBody()));
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /install token/i);
  // The existing configuration must not have been overwritten.
  assert.equal(
    readEnvFile(dir),
    ['DATABASE_HOST=db.example.com', 'DATABASE_PORT=5432', ''].join('\n')
  );
});

test('rejects a wrong install token', async () => {
  freshInstallDir(null);
  useFakeDb(false);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(null, configBody(), 'not-the-install-token')
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /install token/i);
});

test('the install token is single-use', async () => {
  freshInstallDir(null);
  useFakeDb(false);
  const { POST } = await loadRoute();
  const installToken = await getInstallToken();

  // First anonymous write with the token succeeds...
  const first = await POST(
    await postRequest(null, configBody(), installToken)
  );
  assert.equal(first.status, 200);

  // ...and the token is consumed: a second anonymous write with the same
  // token is rejected even though the install is still incomplete.
  const second = await POST(
    await postRequest(null, configBody(), installToken)
  );
  assert.equal(second.status, 401);
  const body = (await second.json()) as { error: string };
  assert.match(body.error, /install token/i);
});

test('guard and write use the same resolved path: NEXUS_CONFIG_PATH elsewhere cannot expose cwd/.env', async () => {
  const dir = freshInstallDir('SENTINEL=true\n');
  // NEXUS_CONFIG_PATH points at a file that does not exist yet, while a real
  // configuration sits at cwd/.env. The permission check must evaluate (and
  // the write must target) the resolved NEXUS_CONFIG_PATH, never cwd/.env.
  const otherConfig = path.join(dir, 'elsewhere', '.env.nexus');
  fs.mkdirSync(path.dirname(otherConfig));
  process.env.NEXUS_CONFIG_PATH = otherConfig;
  useFakeDb(true);
  try {
    const { POST } = await loadRoute();
    const response = await POST(
      await postRequest(null, configBody(), await getInstallToken())
    );
    assert.equal(response.status, 200);
    // The real configuration at cwd/.env must not have been overwritten.
    assert.equal(readEnvFile(dir), 'SENTINEL=true\n');
    // The write went to the resolved NEXUS_CONFIG_PATH instead.
    assert.ok(fs.existsSync(otherConfig));
    assert.match(
      fs.readFileSync(otherConfig, 'utf8'),
      /^DATABASE_HOST=/m
    );
  } finally {
    delete process.env.NEXUS_CONFIG_PATH;
  }
});

test('a directory at NEXUS_CONFIG_PATH is rejected explicitly and cannot overwrite cwd/.env', async () => {
  const dir = freshInstallDir('SENTINEL=true\n');
  // A directory at the configuration path can never be written to. The
  // guard must reject it explicitly (not authorise a write that would
  // fail, and never touch the real .env at cwd).
  const dirConfig = path.join(dir, 'config-dir');
  fs.mkdirSync(dirConfig);
  process.env.NEXUS_CONFIG_PATH = dirConfig;
  useFakeDb(true);
  try {
    const { POST } = await loadRoute();
    const response = await POST(
      await postRequest(null, configBody(), await getInstallToken())
    );
    assert.equal(response.status, 500);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /directory/i);
    // The real configuration at cwd/.env must not have been overwritten.
    assert.equal(readEnvFile(dir), 'SENTINEL=true\n');
  } finally {
    delete process.env.NEXUS_CONFIG_PATH;
  }
});

test('rejects a value containing a newline instead of injecting variables', async () => {
  const dir = freshInstallDir(null);
  useFakeDb(false);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(
      null,
      configBody({
        database: {
          host: 'db.example.com',
          port: '5432',
          name: 'nexus',
          user: 'nexus',
          password: 'secret\nADMIN_EMAIL=attacker@example.com\n',
        },
      }),
      await getInstallToken()
    )
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /database\.password/i);

  // Nothing was written: the injected variable never reached the file.
  assert.equal(fs.existsSync(path.join(dir, '.env')), false);
});

test('rejects a value containing carriage returns or other control characters', async () => {
  const dir = freshInstallDir(null);
  useFakeDb(false);
  const { POST } = await loadRoute();
  const response = await POST(
    await postRequest(
      null,
      configBody({ nexusSecret: `${SECRET}\r` }),
      await getInstallToken()
    )
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /nexusSecret/i);
});

test('quotes values that are not safe unquoted and keeps them readable', async () => {
  const dir = freshInstallDir(null);
  useFakeDb(false);
  const { POST } = await loadRoute();
  const tricky = 'p@ss #1 "x" \\ y';
  const response = await POST(
    await postRequest(
      null,
      configBody({
        database: {
          host: 'db.example.com',
          port: '5432',
          name: 'nexus',
          user: 'nexus',
          password: tricky,
        },
      }),
      await getInstallToken()
    )
  );
  assert.equal(response.status, 200);

  const written = readEnvFile(dir);
  // The value is quoted, so the '#' cannot truncate it and the line cannot
  // be broken by the value itself.
  assert.ok(
    written.includes(`DATABASE_PASSWORD="${tricky.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`),
    `expected the password to be quoted in:\n${written}`
  );

  // Reading the file back with the install code's parser yields the
  // original value.
  const parsed: Record<string, string> = {};
  written.split('\n').forEach((line) => {
    const [key, ...valueParts] = line.split('=');
    if (key && valueParts.length > 0) {
      parsed[key.trim()] = valueParts.join('=').trim();
    }
  });
  const raw = parsed['DATABASE_PASSWORD'];
  assert.ok(raw.startsWith('"') && raw.endsWith('"'));
  assert.equal(
    raw.slice(1, -1).replace(/\\(["\\])/g, '$1'),
    tricky
  );
});
