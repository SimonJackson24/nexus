import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { host, port, database, user, password } = body;

    if (!host || !port || !database || !user) {
      return NextResponse.json(
        { error: 'Database configuration is required' },
        { status: 400 }
      );
    }

    // This route executes the full schema, so it must not be open to anyone.
    // While the database is fresh (no users table yet) it is the one-time
    // install step and may run anonymously (the install wizard has no
    // session yet). Once an admin exists, only a caller with a verified
    // admin session may re-run it, so an attacker cannot re-run setup
    // against the application database. The session comes from the signed
    // nexus_token cookie via the project's own sign-in check, never from a
    // client-supplied header.
    const { getSession } = await import('@/lib/auth/middleware');
    const session = await getSession(request);

    const { Pool } = await import('pg');
    const pool = new Pool({
      host,
      port,
      database,
      user,
      password,
      connectionTimeoutMillis: 30000,
    });

    // Decide whether this is a re-run against an established database.
    let adminExists = false;
    try {
      const existing = await pool.query(
        'SELECT id FROM users WHERE is_admin = TRUE LIMIT 1'
      );
      adminExists = existing.rows.length > 0;
    } catch (err: any) {
      // Only a missing table (Postgres code 42P01, undefined_table) means a
      // fresh database. Any other failure (permission denied, timeout, a
      // differently-named column) must NOT be silently treated as "fresh":
      // fail closed and refuse to run the schema.
      if (!err || err.code !== '42P01') {
        await pool.end();
        return NextResponse.json(
          {
            error:
              'Could not verify database state: ' +
              (err?.message || 'unknown error'),
          },
          { status: 500 }
        );
      }
      adminExists = false;
    }

    if (adminExists) {
      if (!session) {
        await pool.end();
        return NextResponse.json(
          { error: 'Authentication required' },
          { status: 401 }
        );
      }
      if (!session.isAdmin) {
        await pool.end();
        return NextResponse.json(
          { error: 'Admin access required' },
          { status: 403 }
        );
      }
    }

    // Read schema - look in multiple locations (db-schema is the new name, not supabase)
    const possiblePaths = [
      path.join(process.cwd(), 'schema.sql'),
      path.join(process.cwd(), 'db-schema', 'schema-pg.sql'),
      path.join(process.cwd(), 'db-schema', 'schema.sql'),
    ];

    let schemaPath = possiblePaths.find(p => fs.existsSync(p));
    
    if (!schemaPath) {
      throw new Error('Schema file not found. Looked for: ' + possiblePaths.join(', '));
    }

    console.log('Using schema file:', schemaPath);
    const schema = fs.readFileSync(schemaPath, 'utf8');
    
    // Execute schema in batches (split by semicolons)
    const statements = schema.split(';').filter(s => s.trim());
    for (const statement of statements) {
      if (statement.trim()) {
        try {
          await pool.query(statement);
        } catch (err: any) {
          // Ignore "already exists" errors
          if (!err.message.includes('already exists') && !err.message.includes('duplicate key') && !err.message.includes('no results to return')) {
            console.warn('Schema statement warning:', err.message);
          }
        }
      }
    }
    
    await pool.end();

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('Database initialization failed:', error);
    return NextResponse.json(
      { error: 'Database initialization failed: ' + error.message },
      { status: 500 }
    );
  }
}
