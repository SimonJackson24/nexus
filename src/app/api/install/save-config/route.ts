import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { verifyInstallToken } from '@/lib/install-token';

// Whether the one-time install token has already authorised a successful
// anonymous write in this server process. The token is single-use: once it
// has been consumed, further anonymous writes are rejected (a verified
// admin session is unaffected).
let installTokenConsumed = false;

// Thrown when a user-supplied field cannot be written safely into the .env
// file. Surfaces as a 400 rather than a 500.
class ConfigValidationError extends Error {}

// Characters that would break the .env line format: everything from NUL to
// US plus DEL. A newline in particular would let a value inject arbitrary
// additional environment variables on the following lines.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

// Values made only of these characters are safe to write unquoted.
const SAFE_UNQUOTED = /^[A-Za-z0-9_./:@-]*$/;

/**
 * Validate and sanitize one user-supplied value for interpolation into the
 * .env file. Rejects control characters (including newlines, which would
 * otherwise inject arbitrary additional environment variables) and quotes
 * values that are not safe unquoted, escaping backslashes and double quotes
 * inside them.
 */
function sanitizeEnvValue(value: unknown, field: string): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (
    typeof value !== 'string' &&
    typeof value !== 'number' &&
    typeof value !== 'boolean'
  ) {
    throw new ConfigValidationError(`${field} must be a string`);
  }
  const str = String(value);
  if (CONTROL_CHARACTERS.test(str)) {
    throw new ConfigValidationError(
      `${field} must not contain newlines or control characters`
    );
  }
  if (SAFE_UNQUOTED.test(str)) {
    return str;
  }
  return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// Parse an existing .env file into a key/value map, using the same naive
// line format the rest of the install code reads. Surrounding quotes are
// stripped so values written by this route (which quotes values that are
// not safe unquoted) read back correctly.
function parseEnvFile(content: string): Record<string, string> {
  const config: Record<string, string> = {};
  content.split('\n').forEach((line) => {
    const [key, ...valueParts] = line.split('=');
    if (key && valueParts.length > 0) {
      config[key.trim()] = stripQuotes(valueParts.join('=').trim());
    }
  });
  return config;
}

function stripQuotes(value: string): string {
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

// The single resolved path of the configuration file. The permission check
// and the write must both use this one path, so the guard can never
// evaluate a different file than the one it authorises overwriting: if
// NEXUS_CONFIG_PATH points elsewhere (or is a directory), the guard would
// otherwise see "no config yet" and allow an anonymous overwrite of the real
// .env at the working directory.
function resolveConfigPath(): string {
  return process.env.NEXUS_CONFIG_PATH
    ? process.env.NEXUS_CONFIG_PATH
    : path.join(process.cwd(), '.env');
}

/**
 * Decide whether this caller may write the .env file.
 *
 * This endpoint writes the application's configuration (database
 * credentials, NEXUS_SECRET_KEY, API keys), so it must not be open to
 * anyone. While the install is incomplete it is the one-time install step,
 * but the anonymous path is not open merely because a configuration file is
 * missing: it is gated behind the one-time install token generated at
 * startup (src/lib/install-token.ts), which the operator supplies to the
 * install step. That covers both incomplete states — no configuration file
 * yet, and a configuration file but no admin created yet — so a caller who
 * reaches the endpoint before an admin exists cannot plant a
 * NEXUS_SECRET_KEY of their choosing. Once an admin exists, only a caller
 * with a verified admin session may overwrite the configuration. The
 * session comes from the signed nexus_token cookie via the project's own
 * sign-in check, never from a client-supplied header.
 *
 * @returns the rejection response to return to the caller, or null to allow
 *   the write; `usedInstallToken` is true when the write was authorised by
 *   the one-time install token, so the caller can mark it consumed once the
 *   write has succeeded.
 */
async function requireInstallPermission(
  request: NextRequest
): Promise<{ error: NextResponse | null; usedInstallToken: boolean }> {
  const { getSession } = await import('@/lib/auth/middleware');
  const session = await getSession(request);

  const configPath = resolveConfigPath();

  // A directory at the configuration path can never be written to. Reject
  // it explicitly instead of authorising a write that would fail (or, if
  // the guard and the write disagreed on the path, silently hit a
  // different file).
  if (fs.existsSync(configPath) && fs.lstatSync(configPath).isDirectory()) {
    return {
      error: NextResponse.json(
        { error: 'Configuration path is a directory' },
        { status: 500 }
      ),
      usedInstallToken: false,
    };
  }

  // A configuration file already exists. Check the database so that a
  // partially completed install (config written, admin not yet created) is
  // still recognised as incomplete — but the anonymous path for it is
  // gated behind the install token like every other anonymous write.
  if (fs.existsSync(configPath)) {
    const config = parseEnvFile(fs.readFileSync(configPath, 'utf8'));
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
      // require a session rather than allowing an anonymous overwrite.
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
  // authorised a successful write it is consumed (see POST).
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

export async function POST(request: NextRequest) {
  try {
    // Gate the write on the install state before anything else: an
    // unauthenticated caller may only write while the install is
    // incomplete, and only with the one-time install token.
    const permission = await requireInstallPermission(request);
    if (permission.error) {
      return permission.error;
    }

    const body = await request.json();
    const { database, ai, redis, github, email, branding, features, nexusSecret } = body;

    if (!database || !nexusSecret) {
      return NextResponse.json(
        { error: 'Database and secret key are required' },
        { status: 400 }
      );
    }

    // Build .env content. Every user-supplied value is validated and
    // sanitized before interpolation: a value containing a newline would
    // otherwise inject arbitrary additional environment variables.
    let envContent = `# Nexus Environment Configuration
# Generated by installation wizard
# Generated at: ${new Date().toISOString()}
# IMPORTANT: This file should have permissions 600 (chmod 600 .env)

# ================================================
# DATABASE (PostgreSQL)
# ================================================
DATABASE_HOST=${sanitizeEnvValue(database.host, 'database.host')}
DATABASE_PORT=${sanitizeEnvValue(database.port, 'database.port')}
DATABASE_NAME=${sanitizeEnvValue(database.name, 'database.name')}
DATABASE_USER=${sanitizeEnvValue(database.user, 'database.user')}
DATABASE_PASSWORD=${sanitizeEnvValue(database.password, 'database.password')}

# ================================================
# NEXUS AUTH
# ================================================
NEXUS_SECRET_KEY=${sanitizeEnvValue(nexusSecret, 'nexusSecret')}

# ================================================
# AI PROVIDERS (Optional)
# ================================================
`;
    
    if (ai?.openaiKey) {
      envContent += `OPENAI_API_KEY=${sanitizeEnvValue(ai.openaiKey, 'ai.openaiKey')}\n`;
    }
    if (ai?.anthropicKey) {
      envContent += `ANTHROPIC_API_KEY=${sanitizeEnvValue(ai.anthropicKey, 'ai.anthropicKey')}\n`;
    }
    if (ai?.minimaxKey) {
      envContent += `MINIMAX_API_KEY=${sanitizeEnvValue(ai.minimaxKey, 'ai.minimaxKey')}\n`;
    }

    envContent += `
# ================================================
# REDIS CACHE (Optional)
# ================================================
REDIS_HOST=${sanitizeEnvValue(redis?.host || 'localhost', 'redis.host')}
REDIS_PORT=${sanitizeEnvValue(redis?.port || '6379', 'redis.port')}
REDIS_PASSWORD=${sanitizeEnvValue(redis?.password || '', 'redis.password')}
REDIS_KEY_PREFIX=${sanitizeEnvValue(redis?.keyPrefix || 'nexus:', 'redis.keyPrefix')}

# ================================================
# GITHUB OAUTH (Optional)
# ================================================
GITHUB_CLIENT_ID=${sanitizeEnvValue(github?.clientId || '', 'github.clientId')}
GITHUB_CLIENT_SECRET=${sanitizeEnvValue(github?.clientSecret || '', 'github.clientSecret')}
GITHUB_REDIRECT_URI=${sanitizeEnvValue(github?.redirectUri || 'http://localhost:3000/api/github/callback', 'github.redirectUri')}

# ================================================
# EMAIL PROVIDER (Optional)
# ================================================
EMAIL_HOST=${sanitizeEnvValue(email?.host || '', 'email.host')}
EMAIL_PORT=${sanitizeEnvValue(email?.port || '587', 'email.port')}
EMAIL_USER=${sanitizeEnvValue(email?.user || '', 'email.user')}
EMAIL_PASSWORD=${sanitizeEnvValue(email?.password || '', 'email.password')}
EMAIL_FROM_NAME=${sanitizeEnvValue(email?.fromName || 'Nexus AI', 'email.fromName')}
EMAIL_FROM_EMAIL=${sanitizeEnvValue(email?.fromEmail || 'noreply@nexus.local', 'email.fromEmail')}
EMAIL_PROVIDER=${sanitizeEnvValue(email?.provider || 'smtp', 'email.provider')}

# ================================================
# SITE BRANDING
# ================================================
SITE_NAME=${sanitizeEnvValue(branding?.siteName || 'Nexus AI', 'branding.siteName')}
SITE_DESCRIPTION=${sanitizeEnvValue(branding?.siteDescription || 'AI-Powered Development Platform', 'branding.siteDescription')}
SITE_LOGO=${sanitizeEnvValue(branding?.siteLogo || '/favicon.ico', 'branding.siteLogo')}
PRIMARY_COLOR=${sanitizeEnvValue(branding?.primaryColor || '#8b5cf6', 'branding.primaryColor')}
SECONDARY_COLOR=${sanitizeEnvValue(branding?.secondaryColor || '#3b82f6', 'branding.secondaryColor')}
ACCENT_COLOR=${sanitizeEnvValue(branding?.accentColor || '#06b6d4', 'branding.accentColor')}
FOOTER_TEXT=${sanitizeEnvValue(branding?.footerText || 'Powered by Nexus AI', 'branding.footerText')}

# ================================================
# FEATURES
# ================================================
ALLOW_REGISTRATION=${features?.allowRegistration ? 'true' : 'false'}
ENABLE_BILLING=${features?.enableBilling ? 'true' : 'false'}
ENABLE_GITHUB_INTEGRATION=${features?.enableGithubIntegration ? 'true' : 'false'}
`;

    // Get the path to write the .env file. This is the same single resolved
    // path the permission check above evaluated: NEXUS_CONFIG_PATH when set,
    // otherwise .env in process.cwd() (/app in the container), which the
    // docker-compose env_file loads from the site root.
    const envPath = resolveConfigPath();
    
    // Write the file
    fs.writeFileSync(envPath, envContent, 'utf8');

    // The write succeeded: consume the one-time install token so it cannot
    // authorise a second anonymous write. (Validation errors above abort
    // before the write, so a rejected body does not burn the token.)
    if (permission.usedInstallToken) {
      installTokenConsumed = true;
    }
    
    // Also set file permissions to 600 (owner read/write only)
    try {
      fs.chmodSync(envPath, 0o600);
    } catch (e) {
      console.warn('Could not set file permissions:', e);
    }

    return NextResponse.json({ 
      success: true,
      message: 'Configuration saved to .env file. Run "docker compose down && docker compose up -d" to apply.',
      envPath
    });
  } catch (error: any) {
    if (error instanceof ConfigValidationError) {
      return NextResponse.json(
        { error: error.message },
        { status: 400 }
      );
    }
    console.error('Error saving config:', error);
    return NextResponse.json(
      { error: 'Failed to save configuration: ' + error.message },
      { status: 500 }
    );
  }
}
