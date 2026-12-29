// POST /api/github/repos/create - Create a new repository with initial files
import { NextRequest, NextResponse } from 'next/server';
import { createRepository, commitInitialFiles } from '@/lib/github/create-repo';
import { requireAuth, getSession } from '@/lib/auth/middleware';

// Limits for the client-supplied files array.
const MAX_FILES = 100;
const MAX_FILE_BYTES = 1024 * 1024; // 1 MiB per file
const MAX_TOTAL_BYTES = 10 * 1024 * 1024; // 10 MiB across all files

// Validate each file entry before committing. Returns an error message, or
// null when every entry is acceptable.
function validateFiles(files: unknown): string | null {
  if (!Array.isArray(files)) {
    return 'files must be an array of { path, content } objects';
  }
  if (files.length > MAX_FILES) {
    return `Too many files (maximum ${MAX_FILES})`;
  }
  let totalBytes = 0;
  for (const file of files) {
    if (!file || typeof file !== 'object') {
      return 'Each file must be an object with path and content';
    }
    const { path: filePath, content } = file as {
      path?: unknown;
      content?: unknown;
    };
    if (typeof filePath !== 'string' || filePath.length === 0) {
      return 'Each file must have a non-empty path';
    }
    if (typeof content !== 'string') {
      return `File "${filePath}" must have string content`;
    }
    if (filePath.includes('..')) {
      return `File path "${filePath}" must not contain ".."`;
    }
    if (filePath.startsWith('/') || filePath.startsWith('\\')) {
      return `File path "${filePath}" must be relative`;
    }
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_FILE_BYTES) {
      return `File "${filePath}" exceeds the maximum size of ${MAX_FILE_BYTES} bytes`;
    }
    totalBytes += bytes;
    if (totalBytes > MAX_TOTAL_BYTES) {
      return `Files exceed the total size of ${MAX_TOTAL_BYTES} bytes`;
    }
  }
  return null;
}

export async function POST(request: NextRequest) {
  const authResponse = await requireAuth(request);
  if (authResponse) return authResponse;

  // Take the acting user from the verified session token rather than from a
  // client-supplied x-user-id header, so a caller cannot create repositories
  // or commit files against another user's GitHub account by changing that
  // header.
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
    const { name, description, isPrivate, files } = body;

    // Validate required fields
    if (!name) {
      return NextResponse.json(
        { error: 'Repository name is required' },
        { status: 400 }
      );
    }

    // Validate name (GitHub repo naming rules)
    const validNameRegex = /^[a-zA-Z0-9._-]+$/;
    if (!validNameRegex.test(name)) {
      return NextResponse.json(
        { error: 'Repository name can only contain alphanumeric characters, hyphens, underscores, and periods' },
        { status: 400 }
      );
    }

    // Validate the files array (paths and sizes) before creating anything,
    // so a caller cannot submit traversal paths, absolute paths, or an
    // unbounded number/size of files.
    if (files !== undefined && files !== null) {
      const filesError = validateFiles(files);
      if (filesError) {
        return NextResponse.json({ error: filesError }, { status: 400 });
      }
    }

    // First create the repository
    const repoResult = await createRepository(userId, name, description || '', isPrivate ?? true, false);

    if (!repoResult.success || !repoResult.repo) {
      return NextResponse.json(
        { error: repoResult.error || 'Failed to create repository' },
        { status: 500 }
      );
    }

    // If files are provided, commit them
    if (files && Array.isArray(files) && files.length > 0) {
      const [owner, repoName] = repoResult.repo.full_name.split('/');
      
      const commitResult = await commitInitialFiles(userId, owner, repoName, files);

      if (!commitResult.success) {
        return NextResponse.json(
          { error: commitResult.error || 'Failed to commit files' },
          { status: 500 }
        );
      }

      return NextResponse.json({
        success: true,
        repo: repoResult.repo,
        files_committed: files.length,
        message: `Created repository "${repoResult.repo.full_name}" with ${files.length} files`,
      });
    }

    return NextResponse.json({
      success: true,
      repo: repoResult.repo,
      message: `Created repository "${repoResult.repo.full_name}"`,
    });
  } catch (error) {
    console.error('Create repo API error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
