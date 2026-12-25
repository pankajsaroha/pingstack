import { dbAdmin as db } from '@/lib/db';
import { connection, isRedisReady } from '@/lib/queue';
import { recordLatency } from '@/lib/server/latency-telemetry';

export interface DashboardStats {
  totalContacts: number;
  totalCampaigns: number;
  conversations: number;
  templatesApproved: number;
  inboundMessages: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  estimatedCostThisMonth: number;
  estimatedCostSinceLastPayment: number;
  lastMetaPaymentAt: string | null;
  metaBudgetLimit: number;
}

export async function getStatsServer(tenantId: string): Promise<DashboardStats | null> {
  if (!tenantId) return null;
  if (!db) return null;

  const startTime = performance.now();

  try {
    // Check Redis Cache first (90 seconds TTL)
    if (isRedisReady(connection)) {
      try {
        const cacheKey = `stats:${tenantId}`;
        const cached = await connection.get(cacheKey);
        if (cached) {
          recordLatency('INBOX', 'dashboard_stats', 'request_latency', performance.now() - startTime, false, { cacheHit: true });
          return JSON.parse(cached) as DashboardStats;
        }
      } catch (cacheErr) {
        console.error('[Stats Cache Server] Failed to read from Redis:', cacheErr);
      }
    }

    // ── Phase 1: Run all independent queries in parallel ──────────────
    const [
      tenantRes,
      templatesRes,
      contactsRes,
      sentRes,
      deliveredRes,
      readRes,
      failedRes,
      inboundRes
    ] = await Promise.all([
      // Tenant billing info
      db.from('tenants')
        .select('last_meta_payment_at, meta_budget_limit, created_at')
        .eq('id', tenantId)
        .single()
        .then(async (res) => {
          if (res.error) {
            const fallback = await db!.from('tenants')
              .select('created_at')
              .eq('id', tenantId)
              .single();
            return { data: fallback.data || { created_at: new Date().toISOString() }, error: null };
          }
          return res;
        }),

      // Approved templates count only (head-only — avoids fetching full template bodies)
      db.from('templates')
        .select('*', { count: 'exact', head: true })
        .eq('tenant_id', tenantId)
        .eq('status', 'APPROVED'),

      // Contact count (head-only, no rows loaded)
      db.from('contacts')
        .select('*', { count: 'exact', head: true })
        .eq('tenant_id', tenantId),

      // Message status counts (all parallel, head-only — no rows loaded)
      db.from('messages').select('*', { count: 'exact', head: true })
        .eq('tenant_id', tenantId).in('status', ['sent', 'delivered', 'read']),
      db.from('messages').select('*', { count: 'exact', head: true })
        .eq('tenant_id', tenantId).in('status', ['delivered', 'read']),
      db.from('messages').select('*', { count: 'exact', head: true })
        .eq('tenant_id', tenantId).eq('status', 'read'),
      db.from('messages').select('*', { count: 'exact', head: true })
        .eq('tenant_id', tenantId).eq('status', 'failed'),
      db.from('messages').select('*', { count: 'exact', head: true })
        .eq('tenant_id', tenantId).eq('direction', 'inbound'),
    ]);

    const tenant = tenantRes.data as {
      last_meta_payment_at?: string | null;
      meta_budget_limit?: number | null;
      created_at?: string | null;
    } | null;
    const totalContacts = contactsRes.count || 0;
    const approvedTemplates = templatesRes.count || 0;

    // ── Phase 2: Determine date range for cost estimation ─────────────
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    let lastPaidDate = tenant?.last_meta_payment_at ? new Date(tenant.last_meta_payment_at) : null;
    if (!lastPaidDate && tenant?.created_at) {
      lastPaidDate = new Date(tenant.created_at);
    }
    const queryStartDate = lastPaidDate && lastPaidDate < startOfMonth
      ? lastPaidDate
      : startOfMonth;
    const needsSeparatePaidQuery = queryStartDate.getTime() < startOfMonth.getTime();

    // ── Phase 3: Fetch billing transactions, conversations, & campaign metrics ─
    const [txMonthRes, txPaidRes, conversationsRes, campaignsRes] = await Promise.all([
      db.from('billing_transactions')
        .select('cost')
        .eq('tenant_id', tenantId)
        .gte('incurred_at', startOfMonth.toISOString()),

      needsSeparatePaidQuery
        ? db.from('billing_transactions')
            .select('cost')
            .eq('tenant_id', tenantId)
            .gte('incurred_at', queryStartDate.toISOString())
        : Promise.resolve(null),

      db.from('conversations_view')
        .select('*', { count: 'exact', head: true })
        .eq('tenant_id', tenantId)
        .not('contact_id', 'is', null),

      db.from('campaigns')
        .select('*', { count: 'exact', head: true })
        .eq('tenant_id', tenantId)
    ]);

    const sumCost = (rows: Array<{ cost?: number | string | null }> | null | undefined) =>
      (rows || []).reduce((acc, t) => acc + Number(t.cost || 0), 0);

    const estimatedCostThisMonth = sumCost(txMonthRes.data);
    const estimatedCostSinceLastPayment = needsSeparatePaidQuery
      ? sumCost(txPaidRes?.data)
      : estimatedCostThisMonth;
    const conversations = conversationsRes.count || 0;
    const totalCampaigns = campaignsRes?.count || 0;

    const stats: DashboardStats = {
      totalContacts,
      totalCampaigns,
      conversations,
      templatesApproved: approvedTemplates,
      inboundMessages: inboundRes.count || 0,
      sent: sentRes.count || 0,
      delivered: deliveredRes.count || 0,
      read: readRes.count || 0,
      failed: failedRes.count || 0,
      estimatedCostThisMonth,
      estimatedCostSinceLastPayment,
      lastMetaPaymentAt: tenant?.last_meta_payment_at || null,
      metaBudgetLimit: tenant?.meta_budget_limit || 1000,
    };

    // Cache computed stats in Redis for 90 seconds
    if (isRedisReady(connection)) {
      try {
        const cacheKey = `stats:${tenantId}`;
        await connection.set(cacheKey, JSON.stringify(stats), 'EX', 90);
      } catch (cacheErr) {
        console.error('[Stats Cache Server] Failed to write to Redis:', cacheErr);
      }
    }

    recordLatency('INBOX', 'dashboard_stats', 'db_latency', performance.now() - startTime, false, { cacheHit: false });
    return stats;
  } catch (err) {
    recordLatency('INBOX', 'dashboard_stats', 'db_latency', performance.now() - startTime, true);
    console.error('[getStatsServer] unexpected error:', err);
    return null;
  }
}
