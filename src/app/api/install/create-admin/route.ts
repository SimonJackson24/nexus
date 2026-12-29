import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';

// Strip matching surrounding quotes from a .env value, undoing the
// escaping the install save-config route applies to values that are not
// safe unquoted. Unquoted values are returned unchanged.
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

// Advisory lock key that serialises admin creation, so two concurrent
// first-run requests cannot both observe "no admin yet" and both insert.
const ADMIN_SETUP_LOCK_KEY = 728374615;

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { email, password, displayName } = body;

    if (!email || !password) {
      return NextResponse.json(
        { error: 'Admin credentials are required' },
        { status: 400 }
      );
    }

    // This endpoint mints administrators, so it must not be open to anyone.
    // While no admin exists it is the one-time install step and may run
    // anonymously (the install wizard has no session yet). Once an admin
    // exists, only a caller with a verified admin session may add another,
    // so an attacker cannot re-run setup to mint administrators.
    // The session comes from the signed nexus_token cookie via the project's
    // own sign-in check, never from a client-supplied header.
    const { getSession } = await import('@/lib/auth/middleware');
    const session = await getSession(request);

    // Get DB config from environment
    const configPath = process.env.NEXUS_CONFIG_PATH 
      ? process.env.NEXUS_CONFIG_PATH
      : path.join(process.cwd(), '.env');
    
    // Check if config file exists and is a file (not a directory - handle Docker mount issues)
    if (!fs.existsSync(configPath) || fs.lstatSync(configPath).isDirectory()) {
      return NextResponse.json(
        { error: 'Database not configured' },
        { status: 500 }
      );
    }
    
    const configContent = fs.readFileSync(configPath, 'utf8');
    const config: Record<string, string> = {};
    configContent.split('\n').forEach((line) => {
      const [key, ...valueParts] = line.split('=');
      if (key && valueParts.length > 0) {
        config[key.trim()] = stripEnvQuotes(valueParts.join('=').trim());
      }
    });

    const { Pool } = await import('pg');
    const pool = new Pool({
      host: config.DATABASE_HOST,
      port: parseInt(config.DATABASE_PORT),
      database: config.DATABASE_NAME,
      user: config.DATABASE_USER,
      password: config.DATABASE_PASSWORD,
      connectionTimeoutMillis: 10000,
    });

    // Hash password and create admin user
    const { hashPassword } = await import('@/lib/auth');
    const hashedPassword = await hashPassword(password);

    // The existence check and the insert run in one transaction holding an
    // advisory lock, so the first-run lock cannot be raced.
    const client = await pool.connect();
    let result;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [
        ADMIN_SETUP_LOCK_KEY,
      ]);

      const existing = await client.query(
        'SELECT id FROM users WHERE is_admin = TRUE LIMIT 1'
      );

      if (existing.rows.length > 0) {
        // An admin already exists: this is no longer the first run.
        if (!session) {
          await client.query('ROLLBACK');
          return NextResponse.json(
            { error: 'Authentication required' },
            { status: 401 }
          );
        }
        if (!session.isAdmin) {
          await client.query('ROLLBACK');
          return NextResponse.json(
            { error: 'Admin access required' },
            { status: 403 }
          );
        }
      }

      result = await client.query(
        `INSERT INTO users (email, password_hash, display_name, is_admin)
         VALUES ($1, $2, $3, TRUE)
         RETURNING id, email, display_name, is_admin, created_at`,
        [email.toLowerCase(), hashedPassword, displayName || 'Admin']
      );

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
      await pool.end();
    }

    return NextResponse.json({
      success: true,
      admin: result.rows[0]
    });
  } catch (error: any) {
    console.error('Admin creation failed:', error);
    return NextResponse.json(
      { error: 'Admin creation failed: ' + error.message },
      { status: 500 }
    );
  }
}
