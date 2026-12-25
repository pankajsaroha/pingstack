import { NextResponse } from 'next/server';
import { dbAdmin as db } from '@/lib/db';
import { getTenantServer } from '@/lib/server/tenant';
import { invalidateTenantCache } from '@/lib/rate-limit';

export async function GET(req: Request) {
  const startTime = performance.now();
  const tenantId = req.headers.get('x-tenant-id');
  if (!tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (!db) {
    console.error('[tenant/me] Database client is not initialized');
    return NextResponse.json({ error: 'Server error: database client unavailable' }, { status: 500 });
  }

  try {
    // Reuse canonical getTenantServer() so SSR and API share one unified cache schema and RBAC check
    const tenant = await getTenantServer();
    if (!tenant) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const totalMs = Math.round((performance.now() - startTime) * 10) / 10;
    return NextResponse.json(tenant, {
      headers: {
        'Cache-Control': 'private, no-store',
        'Server-Timing': `tenant;dur=${totalMs}`,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[tenant/me] unexpected error', { tenantId, error: message });
    return NextResponse.json({ error: 'Unexpected server error', details: message }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  const tenantId = req.headers.get('x-tenant-id');
  if (!tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  if (!db) return NextResponse.json({ error: 'Server error: database client unavailable' }, { status: 500 });

  try {
    const body = await req.json();
    const updatePayload: Record<string, string> = {};
    if (typeof body.timezone === 'string') updatePayload.timezone = body.timezone;
    if (typeof body.name === 'string' && body.name.trim()) updatePayload.name = body.name.trim();

    if (Object.keys(updatePayload).length === 0) {
      return NextResponse.json({ error: 'No valid fields to update' }, { status: 400 });
    }

    const { data, error } = await db.from('tenants')
      .update(updatePayload)
      .eq('id', tenantId)
      .select()
      .single();

    if (error) throw error;

    // Invalidate Redis cache on profile updates
    await invalidateTenantCache(tenantId);

    return NextResponse.json(data);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[tenant/me PATCH] unexpected error', { tenantId, error: message, raw: err });
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
