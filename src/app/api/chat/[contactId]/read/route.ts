import { NextResponse } from 'next/server';
import { db } from '@/lib/db';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: Request, { params }: { params: Promise<{ contactId: string }> }) {
  const tenantId = req.headers.get('x-tenant-id');
  const userId = req.headers.get('x-user-id');
  if (!tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!userId) return NextResponse.json({ error: 'Unauthorized: Missing user identity' }, { status: 401 });
  if (!db) return NextResponse.json({ error: 'Server error: database client unavailable' }, { status: 500 });

  const { contactId } = await params;

  try {
    // Enforce existing workspace/team inbox authorization
    const { hasWorkspacePermission, getUserTeamIdsServer, getEffectiveWorkspaceRole } = await import('@/lib/server/teams');
    const canViewInbox = await hasWorkspacePermission(userId, tenantId, 'inbox_view');
    if (!canViewInbox) {
      return NextResponse.json(
        { error: 'Forbidden: You do not have permission to view conversations.', code: 'PERMISSION_DENIED' },
        { status: 403 }
      );
    }

    const isUuid = UUID_REGEX.test(contactId);

    // Resolve saved contact (by UUID or phone number) so both linked and unlinked inbound messages are updated
    let contact: { id: string; phone_number: string | null } | null = null;
    if (isUuid) {
      const { data } = await db
        .from('contacts')
        .select('id, phone_number')
        .eq('id', contactId)
        .eq('tenant_id', tenantId)
        .maybeSingle();
      contact = data;
    } else {
      const cleanId = contactId.replace(/\D/g, '');
      const lookupVariants = Array.from(new Set([contactId, cleanId, cleanId ? `+${cleanId}` : ''].filter(Boolean)));
      if (lookupVariants.length > 0) {
        const { data } = await db
          .from('contacts')
          .select('id, phone_number')
          .eq('tenant_id', tenantId)
          .or(lookupVariants.map((p) => `phone_number.eq.${p}`).join(','))
          .maybeSingle();
        contact = data;
      }
    }

    // Team Member assignment check (same rules as GET /api/chat/[contactId])
    const effectiveRole = await getEffectiveWorkspaceRole(userId, tenantId);
    const isWorkspaceAdmin = effectiveRole === 'admin';
    const assignmentContactId = contact?.id || (isUuid ? contactId : null);
    if (!isWorkspaceAdmin && assignmentContactId) {
      const { data: assignment } = await db
        .from('conversation_assignments')
        .select('team_id, assigned_user_id')
        .eq('tenant_id', tenantId)
        .eq('contact_id', assignmentContactId)
        .maybeSingle();

      if (assignment) {
        const userTeams = await getUserTeamIdsServer(userId, tenantId);
        const isAssignedDirectly = assignment.assigned_user_id === userId;
        const isInAssignedTeam = assignment.team_id ? userTeams.includes(assignment.team_id) : false;

        if (assignment.team_id && !isInAssignedTeam && !isAssignedDirectly) {
          return NextResponse.json(
            { error: 'Forbidden: You do not have access to this conversation.', code: 'PERMISSION_DENIED' },
            { status: 403 }
          );
        }
        if (assignment.assigned_user_id && !assignment.team_id && !isAssignedDirectly) {
          return NextResponse.json(
            { error: 'Forbidden: You do not have access to this conversation.', code: 'PERMISSION_DENIED' },
            { status: 403 }
          );
        }
      }
    }

    // Build PostgREST OR filter safely: NEVER pass a non-UUID phone number into uuid column `contact_id`
    const orConditions: string[] = [];
    if (contact?.id) {
      orConditions.push(`contact_id.eq.${contact.id}`);
    }
    if (isUuid && contactId !== contact?.id) {
      orConditions.push(`contact_id.eq.${contactId}`);
    }

    const targetPhone = contact?.phone_number || (!isUuid ? contactId : null);
    let cleanPhone: string | null = null;
    if (targetPhone) {
      const raw = String(targetPhone).trim();
      const digits = raw.replace(/\D/g, '');
      cleanPhone = digits || null;
      const phoneVariants = Array.from(new Set([raw, digits, digits ? `+${digits}` : ''].filter(Boolean)));
      for (const p of phoneVariants) {
        orConditions.push(`phone_number.eq.${p}`);
      }
    }

    if (orConditions.length === 0) {
      return NextResponse.json({ success: true, updatedCount: 0, contactId });
    }

    const uniqueConditions = Array.from(new Set(orConditions));
    const { data: updatedRows, error } = await db
      .from('messages')
      .update({ status: 'read' })
      .eq('tenant_id', tenantId)
      .or(uniqueConditions.join(','))
      .eq('direction', 'inbound')
      .eq('status', 'received')
      .select('id');

    if (error) throw error;

    return NextResponse.json({
      success: true,
      updatedCount: updatedRows?.length || 0,
      contactId: contact?.id || contactId,
      phoneKey: cleanPhone,
    });
  } catch (err: unknown) {
    console.error('Mark as read error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to mark conversation as read' },
      { status: 500 }
    );
  }
}
