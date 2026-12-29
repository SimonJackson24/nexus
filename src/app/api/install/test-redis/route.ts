import { NextRequest, NextResponse } from 'next/server';
import net from 'net';
import fs from 'fs';
import path from 'path';
import { verifyInstallToken } from '@/lib/install-token';

// Whether the one-time install token has already authorised a successful
// anonymous connection test in this server process. The token is single-use:
// once it has been consumed, further anonymous tests are rejected (a verified
// admin session is unaffected).
let installTokenConsumed = false;

// Thrown when a caller-supplied redis field cannot be used as a target.
// Surfaces as a 400 rather than a 500.
class TargetValidationError extends Error {}

// Strip matching surrounding quotes from a .env value, undoing the escaping
// the install save-config route applies to values that are not safe
// unquoted. Unquoted values are returned unchanged.
function stripEnvQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    const inner = value.slice(1, -1);
    return value.startsWith('"')
      ? inner.replace(/\\(["\\])/g, '$1')
      : inner;
  }
  return value;
}

// Parse an existing .env file into a key/value map, using the same naive
// line format the rest of the install code reads.
function parseEnvFile(content: string): Record<string, string> {
  const config: Record<string, string> = {};
  content.split('\n').forEach((line) => {
    const [key, ...valueParts] = line.split('=');
    if (key && valueParts.length > 0) {
      config[key.trim()] = stripEnvQuotes(valueParts.join('=').trim());
    }
  });
  return config;
}

function configFilePath(): string {
  return process.env.NEXUS_CONFIG_PATH
    ? process.env.NEXUS_CONFIG_PATH
    : path.join(process.cwd(), '.env');
}

// The server-side configuration, or null when no configuration file exists
// yet (the first run of the install wizard).
function readConfigFile(): Record<string, string> | null {
  const configPath = configFilePath();
  if (!fs.existsSync(configPath) || fs.lstatSync(configPath).isDirectory()) {
    return null;
  }
  return parseEnvFile(fs.readFileSync(configPath, 'utf8'));
}

/**
 * Decide whether this caller may make the server open a connection.
 *
 * This endpoint makes the server dial an address, so it must not be open to
 * anyone. While the install is incomplete it is the one-time install step,
 * but the anonymous path is not open merely because a configuration file is
 * missing or no admin exists yet: it is gated behind the one-time install
 * token generated at startup (src/lib/install-token.ts), which the operator
 * supplies to the install step. That covers both incomplete states — no
 * configuration file yet, and a configuration file but no admin created yet —
 * so an attacker who can reach the endpoint but cannot read the server's
 * startup log cannot make the server dial an arbitrary internal host and
 * port. Once an admin exists, only a caller with a verified admin session
 * may use it. The session comes from the signed nexus_token cookie via the
 * project's own sign-in check, never from a client-supplied header.
 *
 * @returns the rejection response to return to the caller, or null to allow
 *   the request; `usedInstallToken` is true when the request was authorised
 *   by the one-time install token, so the caller can mark it consumed once
 *   the connection test has succeeded.
 */
async function requireInstallPermission(
  request: NextRequest
): Promise<{ error: NextResponse | null; usedInstallToken: boolean }> {
  const { getSession } = await import('@/lib/auth/middleware');
  const session = await getSession(request);

  const config = readConfigFile();

  // A configuration file already exists. Check the database so that a
  // partially completed install (config written, admin not yet created) is
  // still recognised as incomplete — but the anonymous path for it is
  // gated behind the install token like every other anonymous install step.
  if (config) {
    const { Pool } = await import('pg');
    const pool = new Pool({
      host: config.DATABASE_HOST,
      port: parseInt(config.DATABASE_PORT),
      database: config.DATABASE_NAME,
      user: config.DATABASE_USER,
      password: config.DATABASE_PASSWORD,
      connectionTimeoutMillis: 10000,
    });

    let adminExists: boolean;
    try {
      const result = await pool.query(
        'SELECT id FROM users WHERE is_admin = TRUE LIMIT 1'
      );
      adminExists = result.rows.length > 0;
    } catch (error) {
      // Fail closed: if the install state cannot be proven incomplete,
      // require a session rather than allowing an anonymous caller.
      console.warn('Could not check for an existing admin:', error);
      adminExists = true;
    } finally {
      await pool.end();
    }

    if (adminExists) {
      if (!session) {
        return {
          error: NextResponse.json(
            { error: 'Authentication required' },
            { status: 401 }
          ),
          usedInstallToken: false,
        };
      }

      if (!session.isAdmin) {
        return {
          error: NextResponse.json(
            { error: 'Admin access required' },
            { status: 403 }
          ),
          usedInstallToken: false,
        };
      }

      return { error: null, usedInstallToken: false };
    }
  }

  // The install is incomplete (no configuration file yet, or one written
  // but no admin created yet). The wizard has no session, so this path is
  // gated behind the one-time install token generated at startup: an
  // attacker who can reach the endpoint but cannot read the server's
  // startup log cannot present it. The token is single-use; once it has
  // authorised a successful connection test it is consumed (see POST).
  if (
    installTokenConsumed ||
    !verifyInstallToken(request.headers.get('x-install-token'))
  ) {
    return {
      error: NextResponse.json(
        { error: 'Valid install token required' },
        { status: 401 }
      ),
      usedInstallToken: false,
    };
  }

  return { error: null, usedInstallToken: true };
}

// A hostname or IP literal: letters, digits, dots, underscores and hyphens.
// Anything else (a URL, a path, whitespace, a control character) is rejected
// rather than handed to the socket.
const HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

function parsePort(value: unknown): number | null {
  const port =
    typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  return port;
}

/**
 * Resolve the address the server is allowed to connect to.
 *
 * The target is the server-side configured redis host and port, never the
 * values the caller supplied: the configuration is the allow-list, so a
 * caller cannot point the server at an arbitrary internal host and port.
 * Only while no configuration exists at all (the first run of the install
 * wizard, which has nothing else to read) are the caller's own values used,
 * and then only after they have been validated as a hostname and a port.
 */
function resolveTarget(
  config: Record<string, string> | null,
  body: { host?: unknown; port?: unknown }
): { host: string; port: number } {
  const configuredHost = (config?.REDIS_HOST || '').trim();
  if (configuredHost) {
    return {
      host: configuredHost,
      port: parsePort(config?.REDIS_PORT) ?? 6379,
    };
  }

  const host = String(body.host ?? '').trim() || 'localhost';
  if (!HOSTNAME.test(host)) {
    throw new TargetValidationError('redis.host is not a valid hostname');
  }
  let port: number;
  if (body.port === undefined || body.port === null || body.port === '') {
    port = 6379;
  } else {
    const parsed = parsePort(body.port);
    if (parsed === null) {
      throw new TargetValidationError('redis.port is not a valid port');
    }
    port = parsed;
  }
  return { host, port };
}

export async function POST(request: NextRequest): Promise<Response> {
  try {
    // Gate the request on the install state before anything else: an
    // unauthenticated caller may only use this while the install is
    // incomplete, and only with the one-time install token.
    const permission = await requireInstallPermission(request);
    if (permission.error) {
      return permission.error;
    }

    const body = await request.json();

    // The address is decided server-side, not by the caller.
    const target = resolveTarget(readConfigFile(), body);

    return new Promise<Response>((resolve, reject) => {
      const socket = new net.Socket();

      socket.setTimeout(5000);

      socket.on('connect', () => {
        socket.destroy();
        // The connection test succeeded: consume the one-time install token
        // so it cannot authorise a second anonymous test. (A failed or
        // rejected request does not burn the token.)
        if (permission.usedInstallToken) {
          installTokenConsumed = true;
        }
        resolve(NextResponse.json({ success: true }));
      });

      socket.on('timeout', () => {
        socket.destroy();
        reject(new Error('Connection timeout'));
      });

      socket.on('error', (err: any) => {
        reject(new Error('Connection failed: ' + err.message));
      });

      socket.connect(target.port, target.host);
    });
  } catch (error: any) {
    if (error instanceof TargetValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error('Redis connection test failed:', error);
    return NextResponse.json(
      { error: 'Redis connection failed: ' + error.message },
      { status: 500 }
    );
  }
}
