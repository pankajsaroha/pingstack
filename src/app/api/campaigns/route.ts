import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { generatePublicId } from '@/lib/utils';
import { isFeatureAllowed } from '@/lib/limits';
import { getCampaignsPageServer, invalidateCampaignsCache } from '@/lib/server/campaigns';

const PAGE_SIZE = 50;

type CreateCampaignBody = {
  name?: string;
  template_id?: string;
  scheduled_at?: string | null;
};

export async function GET(req: Request) {
  const tenantId = req.headers.get('x-tenant-id');
  const userId = req.headers.get('x-user-id');
  if (!tenantId || !userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { hasWorkspacePermission } = await import('@/lib/server/teams');
  const canView = await hasWorkspacePermission(userId, tenantId, 'campaigns_view');
  if (!canView) {
    return NextResponse.json({ error: 'Forbidden: You do not have permission to view campaigns.', code: 'PERMISSION_DENIED' }, { status: 403 });
  }

  if (!db) return NextResponse.json({ error: 'Server error: database client unavailable' }, { status: 500 });

  try {
    const url = new URL(req.url);
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
    const pageSize = Math.min(100, parseInt(url.searchParams.get('pageSize') || String(PAGE_SIZE), 10));

    // Reuse canonical server loader so SSR and API share one Redis cache schema and status computation
    const payload = await getCampaignsPageServer(tenantId, page, pageSize);

    return NextResponse.json(payload, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (err: unknown) {
    console.error('Campaigns GET handler error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Internal server error' },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const tenantId = req.headers.get('x-tenant-id');
  const userId = req.headers.get('x-user-id');
  if (!tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!db) return NextResponse.json({ error: 'Server error: database client unavailable' }, { status: 500 });

  if (userId) {
    const { hasWorkspacePermission } = await import('@/lib/server/teams');
    const canCreateCampaign = await hasWorkspacePermission(userId, tenantId, 'campaigns_create');
    if (!canCreateCampaign) {
      return NextResponse.json({
        error: 'Forbidden: You do not have permission to create campaigns.',
        code: 'PERMISSION_DENIED'
      }, { status: 403 });
    }
  }

  const { name, template_id, scheduled_at } = await req.json() as CreateCampaignBody;
  if (!name || !template_id) return NextResponse.json({ error: 'Missing fields' }, { status: 400 });

  if (scheduled_at) {
    const allowed = await isFeatureAllowed(tenantId, 'scheduled_campaigns');
    if (!allowed) {
      return NextResponse.json({
        error: 'Campaign scheduling is a Growth plan feature. Please upgrade to Growth or Pro to schedule campaigns in advance.',
        code: 'FEATURE_GATED'
      }, { status: 403 });
    }
  }

  const publicId = generatePublicId('c');
  const { data, error } = await db.from('campaigns')
    .insert({ tenant_id: tenantId, public_id: publicId, name, template_id, scheduled_at, status: scheduled_at ? 'scheduled' : 'draft' })
    .select().single();

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });

  // Invalidate all campaign list cache pages for this tenant
  await invalidateCampaignsCache(tenantId);

  return NextResponse.json(data);
}

export async function DELETE(req: Request) {
  const tenantId = req.headers.get('x-tenant-id');
  const userId = req.headers.get('x-user-id');
  if (!tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!db) return NextResponse.json({ error: 'Server error: database client unavailable' }, { status: 500 });

  if (userId) {
    const { hasWorkspacePermission } = await import('@/lib/server/teams');
    const canDelete = await hasWorkspacePermission(userId, tenantId, 'campaigns_create');
    if (!canDelete) {
      return NextResponse.json({
        error: 'Forbidden: You do not have permission to delete campaigns.',
        code: 'PERMISSION_DENIED'
      }, { status: 403 });
    }
  }

  try {
    const { id, deleteMessages } = await req.json();
    if (!id) return NextResponse.json({ error: 'Missing campaign id' }, { status: 400 });

    if (deleteMessages) {
      // Delete associated message records completely from DB
      await db.from('messages').delete().eq('campaign_id', id).eq('tenant_id', tenantId);
    } else {
      // Preserve individual contact chat history by unlinking campaign_id
      await db.from('messages').update({ campaign_id: null }).eq('campaign_id', id).eq('tenant_id', tenantId);
    }

    // Delete campaign record from history
    const { error } = await db.from('campaigns').delete().eq('id', id).eq('tenant_id', tenantId);
    if (error) throw error;

    // Invalidate Redis cache for this tenant
    await invalidateCampaignsCache(tenantId);

    return NextResponse.json({ success: true });
  } catch (err: any) {
    console.error('Campaign DELETE route error:', err);
    return NextResponse.json({ error: err.message || 'Failed to delete campaign' }, { status: 500 });
  }
}
