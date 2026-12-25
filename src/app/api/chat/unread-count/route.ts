import { NextResponse } from 'next/server';
import { db } from '@/lib/db';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: Request) {
  const tenantId = req.headers.get('x-tenant-id');
  if (!tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!db) return NextResponse.json({ count: 0, contactIds: [] });

  try {
    // Query unread inbound messages directly so both saved contacts (contact_id)
    // and unknown-number conversations (contact_id IS NULL, keyed by clean phone_number)
    // are counted accurately and match GET /api/chat/conversations keys.
    const { data, error } = await db
      .from('messages')
      .select('contact_id, phone_number')
      .eq('tenant_id', tenantId)
      .eq('direction', 'inbound')
      .eq('status', 'received');

    if (error) {
      console.error('[unread-count API error]:', error.message);
      return NextResponse.json({ count: 0, contactIds: [] });
    }

    const unreadMessages = (data || []) as Array<{ contact_id: string | null; phone_number: string | null }>;
    if (unreadMessages.length === 0) {
      return NextResponse.json({ count: 0, contactIds: [] });
    }

    // Resolve any unlinked inbound phone numbers that actually match a saved contact
    const unlinkedCleanPhones = Array.from(
      new Set(
        unreadMessages
          .filter((m) => !m.contact_id && m.phone_number)
          .map((m) => String(m.phone_number).replace(/\D/g, ''))
          .filter(Boolean)
      )
    );

    const phoneToContactId = new Map<string, string>();
    if (unlinkedCleanPhones.length > 0) {
      const phoneFilter = unlinkedCleanPhones
        .map((p) => `phone_number.eq.${p},phone_number.eq.+${p}`)
        .join(',');
      const { data: matchedContacts } = await db
        .from('contacts')
        .select('id, phone_number')
        .eq('tenant_id', tenantId)
        .or(phoneFilter);

      for (const c of (matchedContacts || []) as Array<{ id: string; phone_number: string | null }>) {
        if (c.phone_number) {
          const clean = c.phone_number.replace(/\D/g, '');
          if (clean) phoneToContactId.set(clean, c.id);
        }
      }
    }

    // Deduplicate unread conversations by canonical conversation key (contact.id or clean phone)
    const conversationKeySet = new Set<string>();
    for (const msg of unreadMessages) {
      if (msg.contact_id) {
        conversationKeySet.add(msg.contact_id);
      } else if (msg.phone_number) {
        const clean = msg.phone_number.replace(/\D/g, '');
        const resolvedId = clean ? phoneToContactId.get(clean) : undefined;
        const key = resolvedId || clean || msg.phone_number;
        if (key) conversationKeySet.add(key);
      }
    }

    const allUnreadKeys = Array.from(conversationKeySet);
    const userId = req.headers.get('x-user-id');

    if (userId && allUnreadKeys.length > 0) {
      const { getEffectiveWorkspaceRole, getUserTeamIdsServer, getConversationAssignmentsServer, hasWorkspacePermission } = await import('@/lib/server/teams');
      const canViewInbox = await hasWorkspacePermission(userId, tenantId, 'inbox_view');
      if (!canViewInbox) {
        return NextResponse.json({ count: 0, contactIds: [] });
      }

      const role = await getEffectiveWorkspaceRole(userId, tenantId);
      if (role !== 'admin') {
        const userTeamIds = await getUserTeamIdsServer(userId, tenantId);
        const uuidContactIds = allUnreadKeys.filter((id) => UUID_REGEX.test(id));
        const assignmentsMap = uuidContactIds.length > 0
          ? await getConversationAssignmentsServer(tenantId, uuidContactIds)
          : new Map();

        const authorizedKeys = allUnreadKeys.filter((key) => {
          const a = assignmentsMap.get(key);
          if (a && a.team_id) {
            return a.assigned_user_id === userId || userTeamIds.includes(a.team_id);
          }
          if (a && a.assigned_user_id && !a.team_id) {
            return a.assigned_user_id === userId;
          }
          return true; // pure unassigned
        });

        return NextResponse.json({
          count: authorizedKeys.length,
          contactIds: authorizedKeys,
        });
      }
    }

    return NextResponse.json({
      count: allUnreadKeys.length,
      contactIds: allUnreadKeys,
    });
  } catch (err: unknown) {
    console.error('[unread-count exception]:', err);
    return NextResponse.json({ count: 0, contactIds: [] });
  }
}
