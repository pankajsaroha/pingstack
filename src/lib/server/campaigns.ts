import { dbAdmin as db } from '@/lib/db';
import { connection, deleteRedisKeysByPattern, isRedisReady } from '@/lib/queue';

const PAGE_SIZE = 50;
const CACHE_TTL = 60; // seconds

export interface CampaignStatsSummary {
  total: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  pending: number;
  raw: Record<string, number>;
}

export interface CampaignWithStats extends Record<string, unknown> {
  id: string;
  status: string;
  stats: CampaignStatsSummary;
}

export interface CampaignsPagePayload {
  data: CampaignWithStats[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

/**
 * Canonical paginated campaign loader shared by SSR (campaigns/page.tsx) and GET /api/campaigns.
 * Uses a single consistent Redis cache schema (`CampaignsPagePayload`) keyed by workspace (`tenantId`)
 * and reconciles live campaign status from message execution counts so SSR and API always agree.
 *
 * SECURITY INVARIANT: Campaigns are workspace-wide entities (not team-filtered). Callers MUST
 * enforce `campaigns_view` workspace RBAC for the authenticated user BEFORE calling this function.
 */
export async function getCampaignsPageServer(
  tenantId: string,
  page = 1,
  pageSize = PAGE_SIZE
): Promise<CampaignsPagePayload> {
  const empty: CampaignsPagePayload = { data: [], page, pageSize, hasMore: false };
  if (!tenantId || !db) return empty;

  const offset = (page - 1) * pageSize;
  const cacheKey = `campaigns:${tenantId}:p${page}:ps${pageSize}`;

  // Check Redis cache (defensively handles both canonical object and legacy array shapes)
  if (isRedisReady(connection)) {
    try {
      const cached = await connection.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.data)) {
          return {
            data: parsed.data as CampaignWithStats[],
            page: typeof parsed.page === 'number' ? parsed.page : page,
            pageSize: typeof parsed.pageSize === 'number' ? parsed.pageSize : pageSize,
            hasMore: typeof parsed.hasMore === 'boolean' ? parsed.hasMore : parsed.data.length === pageSize,
          };
        }
        if (Array.isArray(parsed)) {
          return {
            data: parsed as CampaignWithStats[],
            page,
            pageSize,
            hasMore: parsed.length === pageSize,
          };
        }
      }
    } catch (e) {
      console.error('[getCampaignsPageServer] Redis read failed:', e);
    }
  }

  try {
    // 1. Fetch paginated campaigns
    const { data: campaigns, error: cErr } = await db
      .from('campaigns')
      .select('*, templates(name)')
      .eq('tenant_id', tenantId)
      .order('created_at', { ascending: false })
      .range(offset, offset + pageSize - 1);

    if (cErr) {
      console.error('[getCampaignsPageServer] campaign query failed:', cErr);
      throw new Error(cErr.message);
    }

    const list = (campaigns || []) as Array<Record<string, unknown> & { id: string; status: string }>;

    // 2. Fetch message status counts scoped ONLY to this page's campaign IDs
    //    Chunked pagination avoids the Supabase / PostgREST default 1,000-row query ceiling
    const statsMap: Record<string, CampaignStatsSummary> = {};
    if (list.length > 0) {
      const campaignIds = list.map((c) => c.id);
      const allMessages: Array<{ campaign_id: string; status: string | null }> = [];
      let from = 0;
      const CHUNK_SIZE = 1000;

      while (true) {
        const { data: chunk, error: mErr } = await db
          .from('messages')
          .select('campaign_id, status')
          .eq('tenant_id', tenantId)
          .in('campaign_id', campaignIds)
          .range(from, from + CHUNK_SIZE - 1);

        if (mErr) {
          console.error('[getCampaignsPageServer] messages query failed:', mErr);
          break;
        }
        if (!chunk || chunk.length === 0) break;
        allMessages.push(...(chunk as Array<{ campaign_id: string; status: string | null }>));
        if (chunk.length < CHUNK_SIZE) break;
        from += CHUNK_SIZE;
      }

      const rawCounts: Record<string, Record<string, number>> = {};
      allMessages.forEach((m) => {
        const campId = m.campaign_id;
        if (!campId) return;
        if (!rawCounts[campId]) {
          rawCounts[campId] = { pending: 0, sent: 0, delivered: 0, read: 0, failed: 0 };
        }
        const status = m.status || 'unknown';
        rawCounts[campId][status] = (rawCounts[campId][status] || 0) + 1;
      });

      // Calculate funnel metrics conforming to WhatsApp delivery semantics:
      // - Sent: all messages accepted by WhatsApp Cloud API (sent + delivered + read)
      // - Delivered: confirmed reached recipient device (delivered + read)
      // - Read: confirmed opened/read by recipient (read)
      // - Failed: delivery failure or rejection (failed)
      // - Total: all recipient message logs (pending + sent + delivered + read + failed)
      campaignIds.forEach((campId: string) => {
        const raw = rawCounts[campId] || { pending: 0, sent: 0, delivered: 0, read: 0, failed: 0 };
        const rawPending = raw.pending || 0;
        const rawSent = raw.sent || 0;
        const rawDelivered = raw.delivered || 0;
        const rawRead = raw.read || 0;
        const rawFailed = raw.failed || 0;

        statsMap[campId] = {
          total: rawPending + rawSent + rawDelivered + rawRead + rawFailed,
          sent: rawSent + rawDelivered + rawRead,
          delivered: rawDelivered + rawRead,
          read: rawRead,
          failed: rawFailed,
          pending: rawPending,
          raw,
        };
      });
    }

    // 3. Merge stats into campaign objects and reconcile accurate live status
    const result: CampaignWithStats[] = list.map((c) => {
      const stats = statsMap[c.id] || {
        total: 0,
        sent: 0,
        delivered: 0,
        read: 0,
        failed: 0,
        pending: 0,
        raw: { pending: 0, sent: 0, delivered: 0, read: 0, failed: 0 },
      };
      const raw = stats.raw || { pending: 0, sent: 0, delivered: 0, read: 0, failed: 0 };
      const pendingCount = raw.pending || 0;
      const failedCount = raw.failed || 0;
      const successCount = (raw.sent || 0) + (raw.delivered || 0) + (raw.read || 0);
      const totalMessages = stats.total || (pendingCount + failedCount + successCount);

      let computedStatus = c.status;

      if (c.status !== 'draft' && c.status !== 'scheduled') {
        if (pendingCount > 0) {
          computedStatus = 'running';
        } else if (totalMessages > 0) {
          if (failedCount === totalMessages) {
            computedStatus = 'failed';
          } else if (failedCount > 0 && successCount > 0) {
            computedStatus = 'partial_success';
          } else if (successCount > 0 && failedCount === 0) {
            computedStatus = 'completed';
          }
        }
      }

      return {
        ...c,
        status: computedStatus,
        stats,
      };
    });

    const payload: CampaignsPagePayload = {
      data: result,
      page,
      pageSize,
      hasMore: list.length === pageSize,
    };

    // Cache canonical payload for 60 seconds
    if (isRedisReady(connection)) {
      try {
        await connection.set(cacheKey, JSON.stringify(payload), 'EX', CACHE_TTL);
      } catch (e) {
        console.error('[getCampaignsPageServer] Redis write failed:', e);
      }
    }

    return payload;
  } catch (err) {
    console.error('[getCampaignsPageServer] unexpected error:', err);
    throw err;
  }
}

export async function getCampaignsServer(tenantId: string, page = 1, pageSize = PAGE_SIZE): Promise<CampaignWithStats[]> {
  try {
    const payload = await getCampaignsPageServer(tenantId, page, pageSize);
    return payload.data;
  } catch {
    return [];
  }
}

/**
 * Invalidates Redis cached campaigns for a tenant
 */
export async function invalidateCampaignsCache(tenantId: string): Promise<void> {
  if (!tenantId || !isRedisReady(connection)) return;
  try {
    await deleteRedisKeysByPattern(`campaigns:${tenantId}:*`, connection);
  } catch (err) {
    console.error('[invalidateCampaignsCache] Redis del failed:', err);
  }
}
