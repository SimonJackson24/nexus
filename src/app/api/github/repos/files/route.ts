// POST /api/github/repos/files - Add/Update files in an existing repository
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, getSession } from '@/lib/auth/middleware';
import { createOrUpdateFile } from '@/lib/github/extended-api';
import { getGitHubAccessToken } from '@/lib/github/api-service';

export async function POST(request: NextRequest) {
  const authResponse = await requireAuth(request);
  if (authResponse) return authResponse;

  // Take the acting user from the verified session token rather than from a
  // client-supplied x-user-id header, so a caller cannot create or overwrite
  // files against another user's repositories with that user's GitHub
  // credentials by changing that header.
  const session = await getSession(request);
  if (!session) {
    return NextResponse.json(
      { error: 'Authentication required' },
      { status: 401 }
    );
  }
  const userId = session.userId;

  try {
    const body = await request.json();
    const { owner, repo, path, content, message, branch } = body;

    // Validate required fields
    if (!owner || !repo || !path || !content || !message) {
      return NextResponse.json(
        { error: 'Missing required fields: owner, repo, path, content, message' },
        { status: 400 }
      );
    }

    // Validate path
    if (path.startsWith('/') || path.includes('..')) {
      return NextResponse.json(
        { error: 'Invalid path: must be relative and cannot contain ".." or start with "/"' },
        { status: 400 }
      );
    }

    const accessToken = await getGitHubAccessToken(userId);
    if (!accessToken) {
      return NextResponse.json({ error: 'GitHub not connected' }, { status: 401 });
    }

    // Base64 encode content
    const encodedContent = Buffer.from(content).toString('base64');

    const result = await createOrUpdateFile(userId, owner, repo, path, {
      message,
      content: encodedContent,
      branch: branch || 'main',
    });

    if (!result) {
      return NextResponse.json(
        { error: 'Failed to add file' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      path,
      message: `Committed "${path}" successfully`,
    });
  } catch (error) {
    console.error('Add file API error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
