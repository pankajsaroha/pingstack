import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { enforceRateLimit } from '@/lib/rate-limit';
import { getConversationsPageServer, type ConversationCursor } from '@/lib/server/chat';

const DEFAULT_API_LIMIT = 30;
const LEGACY_UNPAGINATED_LIMIT = 50;

export async function GET(req: Request) {
  const tenantId = req.headers.get('x-tenant-id');
  const userId = req.headers.get('x-user-id');

  if (!tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized: Missing user identity' }, { status: 401 });
  }
  if (!db) {
    return NextResponse.json({ error: 'Server error: database client unavailable' }, { status: 500 });
  }

  try {
    const limitCheck = await enforceRateLimit(tenantId, 'read_list');
    if (limitCheck.limited && limitCheck.response) {
      return limitCheck.response;
    }

    const { searchParams } = new URL(req.url);
    const requestedTeamId = searchParams.get('teamId');
    const paginatedMode = searchParams.get('paginated') === '1';
    const rawLimit = searchParams.get('limit');
    const parsedLimit = rawLimit ? parseInt(rawLimit, 10) : NaN;
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
      ? parsedLimit
      : (paginatedMode ? DEFAULT_API_LIMIT : LEGACY_UNPAGINATED_LIMIT);

    const cursorCreatedAt = searchParams.get('cursorCreatedAt');
    const cursorId = searchParams.get('cursorId');
    const cursor: ConversationCursor | null =
      cursorCreatedAt && cursorId
        ? { createdAt: cursorCreatedAt, id: cursorId }
        : null;

    const result = await getConversationsPageServer({
      tenantId,
      userId,
      teamId: requestedTeamId,
      limit,
      cursor,
    });

    if (result.status === 'unauthorized') {
      return NextResponse.json(
        { error: result.errorMessage || 'Unauthorized' },
        { status: 401, headers: { 'Cache-Control': 'private, no-store' } }
      );
    }

    if (result.status === 'forbidden') {
      return NextResponse.json(
        {
          error: result.errorMessage || 'Forbidden: You do not have permission to view inbox conversations.',
          code: 'PERMISSION_DENIED',
        },
        { status: 403, headers: { 'Cache-Control': 'private, no-store' } }
      );
    }

    if (paginatedMode) {
      return NextResponse.json(
        {
          conversations: result.conversations,
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
        },
        { headers: { 'Cache-Control': 'private, no-store' } }
      );
    }

    return NextResponse.json(result.conversations, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (err: unknown) {
    console.error('Conversations Load Error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to load conversations' },
      { status: 500 }
    );
  }
}
