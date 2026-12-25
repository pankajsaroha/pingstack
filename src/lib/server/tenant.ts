import { headers } from 'next/headers';
import { cache } from 'react';
import { dbAdmin as db } from '@/lib/db';
import { connection, isRedisReady } from '@/lib/queue';
import { ensureFreshLimits } from '@/lib/limits';
import { recordLatency } from '@/lib/server/latency-telemetry';
import { Tenant } from '@/types';

// cache() deduplicates repeated invocations of getTenantServer during a single page request lifecycle (e.g. layout + page renders)
export const getTenantServer = cache(async (): Promise<Tenant | null> => {
  const startTime = performance.now();
  const reqHeaders = await headers();
  const tenantId = reqHeaders.get('x-tenant-id');
  const userId = reqHeaders.get('x-user-id');

  if (!tenantId || !db) {
    return null;
  }

  const cacheKey = `tenant:me:${tenantId}:${userId || 'anon'}`;

  // 1. Read cached tenant profile from Redis across soft page navigations
  if (isRedisReady(connection)) {
    try {
      const cached = await connection.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        // Guard against legacy/mismatched cache shapes so malformed entries never corrupt tenant state
        if (parsed && typeof parsed === 'object' && parsed.id === tenantId && !('tenantData' in parsed)) {
          recordLatency('AUTH', 'session', 'request_latency', performance.now() - startTime, false, { cacheHit: true });
          return parsed as Tenant;
        }
      }
    } catch (e) {
      console.error('[getTenantServer] Redis read error:', e);
    }
  }

  try {
    // Single joined query for tenant + whatsapp_accounts & parallel user lookup
    const [tenantResult, userResult] = await Promise.all([
      db.from('tenants')
        .select('*, whatsapp_accounts(id, provider, status, phone_number_id, business_id)')
        .eq('id', tenantId)
        .single(),
      userId ? db.from('users').select('id, name, email, role, workspace_role, tenant_id').eq('id', userId).maybeSingle() : Promise.resolve({ data: null, error: null })
    ]);

    if (tenantResult.error || !tenantResult.data) {
      console.error('[getTenantServer] tenant query failed or empty:', tenantResult.error);
      return null;
    }

    const tenantData = tenantResult.data;
    const waArray = tenantData.whatsapp_accounts;
    const whatsappAccount = Array.isArray(waArray) && waArray.length > 0 ? waArray[0] : null;

    // Auto-check live status with Meta if pending
    if (whatsappAccount && whatsappAccount.provider === 'META' && whatsappAccount.phone_number_id && whatsappAccount.access_token && whatsappAccount.status !== 'CONNECTED') {
      try {
        const { decrypt } = await import('@/lib/encryption');
        const { fetchMetaPhoneNumberStatus } = await import('@/lib/whatsapp');
        const decryptedToken = decrypt(whatsappAccount.access_token);
        const metaStatus = await fetchMetaPhoneNumberStatus(whatsappAccount.phone_number_id, decryptedToken);
        
        if (metaStatus.isApproved) {
          whatsappAccount.status = 'CONNECTED';
          await db.from('whatsapp_accounts').update({ status: 'CONNECTED', updated_at: new Date().toISOString() }).eq('id', whatsappAccount.id);
        } else if (metaStatus.status && metaStatus.status !== whatsappAccount.status) {
          whatsappAccount.status = metaStatus.status;
          await db.from('whatsapp_accounts').update({ status: metaStatus.status, updated_at: new Date().toISOString() }).eq('id', whatsappAccount.id);
        }
      } catch (checkErr) {
        console.warn('[getTenantServer] Meta live status check warning:', checkErr);
      }
    }

    // Clean nested key to keep tenant shape consistent
    delete tenantData.whatsapp_accounts;

    const tenant = await ensureFreshLimits(tenantId, tenantData);

    const planType = tenant?.plan_type || 'starter';
    const pendingPlanType = tenant?.pending_plan_type || null;
    const subStatus = tenant?.subscription_status;
    const createdAt = tenant?.created_at ? new Date(tenant.created_at) : new Date();

    const isTrial = planType === 'starter' && subStatus !== 'active';
    const trialExpiresAt = new Date(createdAt.getTime() + 15 * 24 * 60 * 60 * 1000);
    const now = new Date();
    const trialDaysLeft = Math.max(0, Math.ceil((trialExpiresAt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));
    const trialExpired = isTrial && now > trialExpiresAt;

    let userName = 'User';
    let userEmail = '';
    let userRole = 'user';
    let workspaceRole: 'admin' | 'member' = 'member';
    let isAuthorizedMember = false;

    if (userResult.data) {
      const u = userResult.data;
      if (u.name) userName = u.name;
      if (u.email) userEmail = u.email;
      if (u.role) userRole = u.role;

      // 1. Platform Admin
      if (u.role === 'admin' || u.role === 'superadmin') {
        isAuthorizedMember = true;
      }

      // 2. Primary workspace membership
      if (u.tenant_id === tenantId && u.workspace_role !== 'removed' && u.workspace_role !== 'inactive' && u.workspace_role !== 'none') {
        isAuthorizedMember = true;
        workspaceRole = u.workspace_role === 'admin' ? 'admin' : 'member';
      } else if (u.email) {
        // 3. Multi-workspace invitation membership
        const { data: acceptedInvite } = await db
          .from('workspace_invitations')
          .select('role')
          .eq('tenant_id', tenantId)
          .eq('email', u.email.toLowerCase().trim())
          .eq('status', 'accepted')
          .maybeSingle();

        if (acceptedInvite) {
          isAuthorizedMember = true;
          workspaceRole = acceptedInvite.role === 'admin' ? 'admin' : 'member';
        }
      }

      // 4. Team membership fallback
      if (!isAuthorizedMember) {
        const { data: teamMembership } = await db
          .from('team_members')
          .select('id')
          .eq('tenant_id', tenantId)
          .eq('user_id', u.id)
          .limit(1);

        if (teamMembership && teamMembership.length > 0) {
          isAuthorizedMember = true;
        }
      }
    }

    // When userId is provided, non-members MUST NOT resolve the workspace
    if (userId && !isAuthorizedMember) {
      console.warn(`[getTenantServer] Unauthorized workspace access attempt by user ${userId} for tenant ${tenantId}`);
      return null;
    }

    const fullTenant: Tenant = {
      ...tenant,
      id: tenantId,
      name: tenant?.name || 'PingStack Workspace',
      plan_type: planType,
      pending_plan_type: pendingPlanType,
      user_id: userId || (userResult.data ? userResult.data.id : undefined),
      user_name: userName,
      user_email: userEmail,
      user_role: userRole,
      workspace_role: workspaceRole,
      is_trial: isTrial,
      trial_expires_at: trialExpiresAt.toISOString(),
      trial_days_left: trialDaysLeft,
      trial_expired: trialExpired,
      whatsapp_account: whatsappAccount || null,
    };

    // 2. Cache in Redis for 5 minutes (300 seconds)
    if (isRedisReady(connection)) {
      try {
        await connection.set(cacheKey, JSON.stringify(fullTenant), 'EX', 300);
      } catch (e) {
        console.error('[getTenantServer] Redis write error:', e);
      }
    }

    recordLatency('AUTH', 'session', 'db_latency', performance.now() - startTime, false, { cacheHit: false });
    return fullTenant;
  } catch (err) {
    recordLatency('AUTH', 'session', 'db_latency', performance.now() - startTime, true);
    console.error('[getTenantServer] unexpected error:', err);
    return null;
  }
});
