import './src/lib/load-env';
import { validateEnv } from './src/lib/env';
import { maskPhone } from './src/lib/pii';

// Validate environment variables on boot
validateEnv();

console.log(`
#########################################
#                                       #
#   🚀 PINGSTACK WORKER v2.1 ACTIVE     #
#      (DATABASE-FIRST RELIABILITY)      #
#                                       #
#########################################
`);

import { Worker, Job, type ConnectionOptions } from 'bullmq';
import IORedis from 'ioredis';
import cron from 'node-cron';
import { sendMetaWhatsAppMessage } from './src/lib/whatsapp';
import { sendWhatsAppMessage, sendWhatsAppTextMessage } from './src/lib/gupshup';
import { dbAdmin as _dbAdmin } from './src/lib/db';
if (!_dbAdmin) throw new Error('Database client (dbAdmin) is not initialized');
const db = _dbAdmin;
import { decrypt } from './src/lib/encryption';
import { messageQueue, campaignQueue, notificationQueue, developerWebhookQueue, deadLetterQueue, deleteRedisKeysByPattern, isRedisReady } from './src/lib/queue';
import { sendInboundMessagePushNotification } from './src/lib/server/push-notifications';
import { deliverDeveloperWebhookJob } from './src/lib/server/developer-webhooks';
import { incrementUsage } from './src/lib/limits';
import { renderTemplateBody } from './src/lib/templates';

type CachedTemplate = { name?: string | null; category?: string | null; content?: string | null };
type CampaignTemplateJoin = { name?: string | null; language?: string | null; content?: string | null } | null;

// Short-lived in-memory template cache for worker (60s TTL) to prevent query storms
const workerTemplateCache = new Map<string, { data: CachedTemplate[]; expiresAt: number }>();

async function getCachedTenantTemplates(tenantId: string) {
  const now = Date.now();
  const cached = workerTemplateCache.get(tenantId);
  if (cached && cached.expiresAt > now) {
    return cached.data;
  }
  const { data: templates } = await db
    .from('templates')
    .select('name, category, content')
    .eq('tenant_id', tenantId);

  const templateList = templates || [];
  workerTemplateCache.set(tenantId, { data: templateList, expiresAt: now + 60_000 });
  return templateList;
}

// Helper to record billing transactions for outbound templates
async function recordBillingIfNecessary(
  tenantId: string,
  contactId: string | null,
  messageType: string | null,
  content: string | null,
  createdAt: string
) {
  if (!contactId) return;

  try {
    // 1. Fetch last inbound message timestamp for this contact
    const { data: lastInbound } = await db
      .from('messages')
      .select('created_at')
      .eq('tenant_id', tenantId)
      .eq('contact_id', contactId)
      .eq('direction', 'inbound')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    // 2. Fetch last billing transaction for this contact
    const { data: lastTx } = await db
      .from('billing_transactions')
      .select('incurred_at')
      .eq('tenant_id', tenantId)
      .eq('contact_id', contactId)
      .order('incurred_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const msgTime = new Date(createdAt).getTime();
    const lastInboundTime = lastInbound ? new Date(lastInbound.created_at).getTime() : 0;
    const lastTxTime = lastTx ? new Date(lastTx.incurred_at).getTime() : 0;

    const isUserWindowOpen = lastInboundTime > 0 && (msgTime - lastInboundTime <= 24 * 60 * 60 * 1000);
    const isBizWindowOpen = lastTxTime > 0 && (msgTime - lastTxTime <= 24 * 60 * 60 * 1000);

    if (!isUserWindowOpen && !isBizWindowOpen) {
      // Start a new chargeable business-initiated conversation!
      // Resolve templates for tenant to determine category/cost using cache
      const templates = await getCachedTenantTemplates(tenantId);

      const categoryCost: Record<string, number> = {
        UTILITY: 0.1150,
        AUTHENTICATION: 0.1150,
        MARKETING: 0.8631
      };

      let category = 'MARKETING';
      if (templates && templates.length > 0 && content) {
        const matchByContent = templates.find((t) => t.content === content);
        if (matchByContent) {
          category = matchByContent.category || 'MARKETING';
        } else {
          const tokenMatch = content.match(/\[Template:\s*([^\]]+)\]/);
          if (tokenMatch) {
            const tName = tokenMatch[1].trim();
            const matchByName = templates.find((t) => t.name === tName);
            if (matchByName) {
              category = matchByName.category || 'MARKETING';
            }
          } else {
            // Regex match
            for (const t of templates) {
              if (t.content) {
                try {
                  const escaped = t.content.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
                  const regexStr = '^' + escaped.replace(/\\\{\\\{\d+\\\}\\\}/g, '.*') + '$';
                  const regex = new RegExp(regexStr);
                  if (regex.test(content)) {
                    category = t.category || 'MARKETING';
                    break;
                  }
                } catch {}
              }
            }
          }
        }
      }

      const cost = categoryCost[category.toUpperCase()] || 0.8631;

      // Log transaction
      const { error: txErr } = await db.from('billing_transactions').insert({
        tenant_id: tenantId,
        contact_id: contactId,
        category,
        cost,
        incurred_at: createdAt
      });

      if (txErr) {
        console.error('[Billing] Failed to insert business-initiated transaction:', txErr);
      } else {
        console.log(`[Billing] Logged business-initiated conversation (cost: ${cost}): contact=${contactId}`);
      }
    } else if (isUserWindowOpen && !isBizWindowOpen) {
      // User window is open, but no billing transaction has recorded this session yet.
      // Log this as a free USER_INITIATED transaction.
      const { error: txErr } = await db.from('billing_transactions').insert({
        tenant_id: tenantId,
        contact_id: contactId,
        category: 'USER_INITIATED',
        cost: 0.0000,
        incurred_at: createdAt
      });

      if (txErr) {
        console.error('[Billing] Failed to insert user-initiated transaction:', txErr);
      } else {
        console.log(`[Billing] Logged free user-initiated conversation: contact=${contactId}`);
      }
    }
  } catch (err: unknown) {
    console.error('[Billing] Error checking/logging transaction:', err instanceof Error ? err.message : err);
  }
}

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
const maskedUrl = redisUrl.replace(/:[^:@]+@/, ':****@'); // Mask password if present
console.log(`[Startup] Connecting to Redis: ${maskedUrl}`);

const connection = new IORedis(redisUrl, {
  maxRetriesPerRequest: null,
  family: 0,
  tls: redisUrl.startsWith('rediss://') ? {} : undefined,
});

const workerConnection = connection as unknown as ConnectionOptions;

connection.on('connect', () => {
  console.log(`✅ [Redis] Connection established successfully to: ${maskedUrl}`);
  console.log(`[Redis] Using TLS: ${redisUrl.startsWith('rediss://') ? 'YES' : 'NO'}`);
});

connection.on('error', (err) => {
  console.error(`❌ [Redis] Connection error for ${maskedUrl}:`, err.message);
});

// --- CRASH PROTECTION ---
process.on('uncaughtException', (err) => {
  console.error('💥 [CRASH] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('💥 [CRASH] Unhandled Rejection at:', promise, 'reason:', reason);
});

if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error('❌ CRITICAL: SUPABASE_SERVICE_ROLE_KEY is missing. Check .env.local path.');
}

// Throttle in-progress campaign list cache invalidations per tenant (2s < 3.5s UI poll interval)
// while always flushing immediately when a campaign finishes so live progress & completion stay real-time.
const CAMPAIGN_CACHE_INVALIDATE_THROTTLE_MS = 2000;
const lastCampaignCacheInvalidation = new Map<string, number>();

async function invalidateTenantCampaignsCache(tenantId: string | undefined, immediate = false) {
  if (!tenantId || !isRedisReady(connection)) return;
  const now = Date.now();
  const last = lastCampaignCacheInvalidation.get(tenantId) || 0;
  if (!immediate && now - last < CAMPAIGN_CACHE_INVALIDATE_THROTTLE_MS) {
    return;
  }
  lastCampaignCacheInvalidation.set(tenantId, now);
  try {
    await deleteRedisKeysByPattern(`campaigns:${tenantId}:*`, connection);
  } catch (e) {
    console.error('[Worker] Redis cache invalidation error:', e);
  }
}

// Helper to update campaign status once all messages for a campaign have finished execution.
// Uses head-only count queries so it avoids O(N^2) row downloads and works accurately for >1,000 recipients.
async function updateCampaignStatusIfFinished(campaignId: string, tenantId?: string) {
  try {
    // 1. Check if any messages are still pending (single head-only count query, immune to 1,000-row cap)
    const { count: pendingCount, error: pendingErr } = await db
      .from('messages')
      .select('*', { count: 'exact', head: true })
      .eq('campaign_id', campaignId)
      .eq('status', 'pending');

    if (pendingErr) {
      console.error('[Worker] Pending count error in updateCampaignStatusIfFinished:', pendingErr);
      return;
    }

    if ((pendingCount || 0) > 0) {
      // Messages are still being processed — throttle cache invalidation to keep live progress fresh without thrashing
      await invalidateTenantCampaignsCache(tenantId, false);
      return;
    }

    // 2. All messages finished — compute exact failed vs success counts (immune to 1,000-row PostgREST cap)
    const [failedRes, successRes] = await Promise.all([
      db
        .from('messages')
        .select('*', { count: 'exact', head: true })
        .eq('campaign_id', campaignId)
        .eq('status', 'failed'),
      db
        .from('messages')
        .select('*', { count: 'exact', head: true })
        .eq('campaign_id', campaignId)
        .in('status', ['sent', 'delivered', 'read']),
    ]);

    if (failedRes.error || successRes.error) {
      console.error('[Worker] Final count error in updateCampaignStatusIfFinished:', failedRes.error || successRes.error);
      return;
    }

    const failed = failedRes.count || 0;
    const success = successRes.count || 0;
    const total = failed + success;
    if (total === 0) return;

    let finalStatus = 'completed';
    if (failed === total) {
      finalStatus = 'failed';
    } else if (failed > 0 && success > 0) {
      finalStatus = 'partial_success';
    } else {
      finalStatus = 'completed';
    }

    await db.from('campaigns').update({ status: finalStatus }).eq('id', campaignId);
    // Always invalidate cache immediately upon campaign completion
    await invalidateTenantCampaignsCache(tenantId, true);
    console.log(`[Worker] Campaign ${campaignId} finished execution -> status updated to '${finalStatus}' (success=${success}, failed=${failed}).`);
  } catch (err) {
    console.error('[Worker] Error in updateCampaignStatusIfFinished:', err);
  }
}

// ---------------------------------------------------------
// 1. Messaging Worker (Processes individual message jobs)
// ---------------------------------------------------------
const worker = new Worker('message-queue', async (job: Job) => {
  const { messageId, phone, components, params, templateId, templateLanguage } = job.data;

  // 0. Validate UUID format
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuidRegex.test(messageId)) {
    console.warn(`⚠️ [Worker] Invalid UUID format for messageId: ${messageId}. Skipping job ${job.id}.`);
    return;
  }

  console.log(`[Worker] --- NEW JOB START: ${job.id} ---`);
  console.log(`[Worker] Job Data: msg=${messageId}, phone=${maskPhone(phone)}, tpl=${templateId}, lang=${templateLanguage}`);

  // 1. Fetch message and its context
  const { data: message, error: dbError } = await db
    .from('messages')
    .select('*, campaigns(templates(name, language, content))')
    .eq('id', messageId)
    .maybeSingle();

  if (dbError) {
    console.error(`❌ [Worker] DB Error fetching message ${messageId} for job ${job.id}:`, {
      error: dbError,
      jobData: job.data
    });
    throw new Error('Database error during message fetch');
  }

  if (!message) {
    console.warn(`⚠️ [Worker] Message ${messageId} not found in DB. Skipping job ${job.id}.`);
    return;
  }

  // --- SOURCE OF TRUTH OVERRIDE ---
  console.log(`[Worker] DB Message Fetched: ID=${messageId}`, { 
    type: message.message_type, 
    hasPath: !!message.media_path,
    campId: message.campaign_id 
  });

  const dbType = message.message_type;
  const hasMediaPath = !!message.media_path;
  const isMedia = ['image', 'video', 'audio', 'document'].includes(dbType) || hasMediaPath;
  const mediaType = isMedia ? (['image', 'video', 'audio', 'document'].includes(dbType) ? dbType : 'document') : null;
  const mediaPath = message.media_path;
  const isDirectText = !templateId && !message.campaign_id && (!isMedia && (dbType === 'text' || !dbType));
  const textContent = message.content;
  const caption = message.content;
  const fileName = message.content || (mediaPath ? mediaPath.split('/').pop() : 'file');

  let resolvedTemplateId = templateId;
  let resolvedTemplateLanguage = templateLanguage;

  if (!isDirectText && !isMedia) {
    // 2. Resolve Template Name/Language
    if (message.campaign_id) {
       const tpl = (message.campaigns as { templates?: CampaignTemplateJoin } | null)?.templates;
       if (tpl) {
         resolvedTemplateId = tpl.name;
         resolvedTemplateLanguage = tpl.language || 'en_US';
       }
    }
  }

  const { data: whatsappAccount } = await db.from('whatsapp_accounts')
    .select('*')
    .eq('tenant_id', message.tenant_id)
    .single();

  if (!whatsappAccount || (!whatsappAccount.access_token && !whatsappAccount.gupshup_api_key)) {
    await db.from('messages').update({ status: 'failed', error: 'Missing credentials' }).eq('id', messageId);
    throw new Error('Tenant missing credentials');
  }

  const provider = whatsappAccount.provider || 'META';

  let result;
  if (provider === 'META') {
    const decryptedToken = decrypt(whatsappAccount.access_token);
    const phoneNumberId = whatsappAccount.phone_number_id;
    const accessToken = decryptedToken;

    const msgTypeDesc = isMedia ? `media:${mediaType}` : (isDirectText ? 'text' : `template:${resolvedTemplateId}`);
    console.log(`[Worker] Sending message ${messageId} to ${phone} type=${msgTypeDesc}...`);

    let payload: Record<string, unknown>;

    const finalComponents = components || (params && params.length > 0 ? [{ type: 'body', parameters: params }] : []);

    if (isMedia && mediaPath && mediaType) {
      // 1. Generate Signed URL for Meta to fetch (1 hour expiry)
      const { data, error: sError } = await db.storage
        .from('chat-media')
        .createSignedUrl(mediaPath, 3600);

      if (sError || !data?.signedUrl) {
        throw new Error(`Failed to generate signed URL: ${sError?.message || 'Unknown error'}`);
      }

      payload = {
        type: mediaType,
        [mediaType]: { 
          link: data.signedUrl,
          ...(caption ? { caption } : {}),
          ...(mediaType === 'document' ? { filename: fileName || mediaPath.split('/').pop() } : {})
        },
      };
    } else if (isDirectText) {
      payload = {
        type: 'text',
        text: { body: textContent || '' },
      };
    } else {
      payload = {
        type: 'template',
        template: {
          name: resolvedTemplateId || '',
          language: { code: resolvedTemplateLanguage || 'en_US' },
          components: finalComponents,
        },
      };
    }

    // Call sendMetaWhatsAppMessage which incorporates fetchWithRetry & exponential backoff
    result = await sendMetaWhatsAppMessage(phoneNumberId, accessToken, phone, payload);

  } else if (provider === 'GUPSHUP') {
    const decryptedApiKey = decrypt(whatsappAccount.gupshup_api_key);
    const appName = whatsappAccount.gupshup_app_name;
    if (isDirectText) {
      result = await sendWhatsAppTextMessage(phone, textContent, appName, decryptedApiKey);
    } else {
      result = await sendWhatsAppMessage(phone, templateId, components || [], appName, decryptedApiKey);
    }
  } else {
    throw new Error(`Unsupported provider: ${provider}`);
  }

  if (result.success) {
    await db.from('messages')
      .update({ status: 'sent', provider_message_id: result.messageId })
      .eq('id', messageId);

    console.log(JSON.stringify({
      event: 'message_dispatch_success',
      tenantId: message.tenant_id,
      campaignId: message.campaign_id || null,
      messageId,
      phone: maskPhone(phone),
      providerMessageId: result.messageId,
      provider,
      timestamp: new Date().toISOString()
    }));

    // Record billing transaction for outbound template messages
    if (!isDirectText && !isMedia) {
      try {
        await recordBillingIfNecessary(
          message.tenant_id,
          message.contact_id,
          dbType,
          message.content,
          message.created_at
        );
      } catch (bErr: unknown) {
        console.error('[Worker] Billing hook failed:', bErr instanceof Error ? bErr.message : bErr);
      }
    }

    if (message.campaign_id) {
      await updateCampaignStatusIfFinished(message.campaign_id, message.tenant_id);
    }
  } else {
    const errorString = String(result.error);
    await db.from('messages')
      .update({ status: 'failed', error: errorString })
      .eq('id', messageId);

    console.error(JSON.stringify({
      event: 'message_dispatch_failed',
      tenantId: message.tenant_id,
      campaignId: message.campaign_id || null,
      messageId,
      phone: maskPhone(phone),
      error: errorString,
      provider,
      timestamp: new Date().toISOString()
    }));

    if (message.campaign_id) {
      await updateCampaignStatusIfFinished(message.campaign_id, message.tenant_id);
    }

    throw new Error(errorString);
  }
}, {
  connection: workerConnection,
  lockDuration: 60000,      // Keep lock for 60s
  stalledInterval: 30000,   // Check for stalls every 30s
  maxStalledCount: 5        // Allow 5 stalls before permanent fail
});

// Listener for failed jobs to record in DB and capture permanently failed messages in Dead Letter Queue (DLQ)
worker.on('failed', async (job: Job | undefined, err: Error) => {
  if (!job) return;
  const { messageId, phone } = job.data;
  const maxAttempts = job.opts.attempts || 3;
  const attemptsMade = job.attemptsMade;

  console.error(`❌ [Worker] Job ${job.id} (msg=${messageId}) failed (attempt ${attemptsMade}/${maxAttempts}): ${err.message}`);

  if (err.name === 'CircuitBreakerOpenError' || err.message?.includes('Circuit Breaker is OPEN')) {
    console.warn('🚨 [Circuit Breaker] Meta API is down/rate-limited. Pausing worker for 30 seconds...');
    try {
      await messageQueue.pause();
      setTimeout(async () => {
        console.log('🔄 [Circuit Breaker] Cooldown complete. Resuming message queue worker...');
        await messageQueue.resume();
      }, 30000);
    } catch {
      // Pause/resume error ignored
    }
  }

  if (messageId) {
    await db.from('messages')
      .update({ status: 'failed', error: err.message })
      .eq('id', messageId);
  }

  if (attemptsMade >= maxAttempts) {
    console.warn(`🚨 [DLQ] Message ${messageId} permanently failed after ${attemptsMade} attempts. Routing to Dead Letter Queue...`);
    try {
      await deadLetterQueue.add('dead-letter-message', {
        messageId,
        phone,
        failedAt: new Date().toISOString(),
        error: err.message,
        originalData: job.data,
        attemptsMade,
        jobId: job.id,
      });
    } catch (dlqErr: unknown) {
      console.error('❌ [DLQ] Failed to push job to dead-letter-queue:', dlqErr instanceof Error ? dlqErr.message : dlqErr);
    }
  }
});

// ---------------------------------------------------------
// 2. Campaign Scheduler Safety Fallback (Runs every minute)
// ---------------------------------------------------------
cron.schedule('* * * * *', async () => {
  const now = new Date().toISOString();

  try {
    // Fetch scheduled campaigns whose time has arrived but haven't started running yet
    const { data: dueCampaigns, error } = await db
      .from('campaigns')
      .select('id, tenant_id, scheduled_at, status')
      .in('status', ['scheduled', 'draft'])
      .not('scheduled_at', 'is', null)
      .lte('scheduled_at', now)
      .limit(50);

    if (error) throw error;
    if (!dueCampaigns || dueCampaigns.length === 0) return;

    console.log(`[Scheduler Fallback] Found ${dueCampaigns.length} scheduled campaigns due for dispatch.`);

    for (const campaign of dueCampaigns) {
      // Check if job is already queued/running in BullMQ
      const existingJob = await campaignQueue.getJob(`campaign-${campaign.id}`);
      if (!existingJob) {
        console.log(`[Scheduler Fallback] Re-enqueueing due campaign ${campaign.id} to campaignQueue.`);
        await campaignQueue.add(
          'process-campaign',
          {
            tenantId: campaign.tenant_id,
            campaignId: campaign.id
          },
          {
            jobId: `campaign-${campaign.id}`
          }
        );
      }
    }
  } catch (err) {
    console.error('❌ [Scheduler Fallback] Error in cron safety check:', err);
  }
});

// ---------------------------------------------------------
// 2.5. Campaign Processing Worker (Processes bulk campaign pipelines)
// ---------------------------------------------------------
const campaignWorker = new Worker('campaign-queue', async (job: Job) => {
  const { tenantId, campaignId, groupIds, contactIds, directData, templateVariables } = job.data;
  console.log(`[Campaign Worker] Processing campaign ${campaignId} for tenant ${tenantId}...`);

  // 1. Get Campaign and Template
  const { data: campaign, error: cErr } = await db.from('campaigns')
    .select('*, templates(name, language, content)')
    .eq('id', campaignId)
    .eq('tenant_id', tenantId)
    .single();

  if (cErr || !campaign) {
    console.error(`[Campaign Worker] Campaign ${campaignId} not found in DB:`, cErr);
    return;
  }

  // Idempotency / Cancellation check
  if (campaign.status === 'cancelled') {
    console.log(`[Campaign Worker] Campaign ${campaignId} is cancelled. Skipping execution.`);
    return;
  }

  // Update campaign status to running upon execution start
  await db.from('campaigns').update({ status: 'running' }).eq('id', campaignId);

  // Resolved recipients list preserving all direct rows (e.g. multi-student rows with same phone)
  const resolvedRecipients: Array<{
    contactId?: string;
    phone: string;
    variables: unknown[];
  }> = [];

  const directPhonesSet = new Set<string>();

  // Helper to resolve template variables for a contact
  const resolveContactVariables = (contact: { name?: string | null; first_name?: string | null; phone_number?: string | null }): string[] => {
    if (!templateVariables || typeof templateVariables !== 'object') return [];
    const sortedKeys = Object.keys(templateVariables).sort((a, b) => Number(a) - Number(b));
    return sortedKeys.map((key) => {
      let val = String(templateVariables[key] || '');
      val = val.replace(/\{\{name\}\}/gi, contact.name || contact.first_name || 'Customer');
      val = val.replace(/\{\{phone\}\}/gi, contact.phone_number || '');
      return val;
    });
  };

  // Precedence Step 1: Process Direct Excel/CSV or explicit recipient rows first
  // This ensures custom per-recipient variables (e.g. from spreadsheet columns) take highest priority.
  if (directData && Array.isArray(directData)) {
    directData.forEach((row: { phone?: string; name?: string; variables?: unknown[]; contactId?: string; contact_id?: string }) => {
      const cleanPhone = String(row.phone || '').replace(/\D/g, '');
      if (cleanPhone.length >= 7) {
        let rowVars = Array.isArray(row.variables) && row.variables.length > 0 ? row.variables : [];
        if (rowVars.length === 0 && templateVariables) {
          const fakeContact = { name: row.name || 'Customer', phone_number: cleanPhone };
          rowVars = resolveContactVariables(fakeContact);
        }
        resolvedRecipients.push({
          contactId: row.contactId || row.contact_id || undefined,
          phone: cleanPhone,
          variables: rowVars,
        });
        directPhonesSet.add(cleanPhone);
      }
    });
  }

  // Precedence Step 1.5: Attach contactId for direct recipient phone numbers if existing contacts exist in workspace
  const directPhonesList = Array.from(directPhonesSet);
  if (directPhonesList.length > 0) {
    const { data: directContacts } = await db
      .from('contacts')
      .select('id, phone_number')
      .in('phone_number', directPhonesList)
      .eq('tenant_id', tenantId);

    if (directContacts && directContacts.length > 0) {
      const phoneToContactMap = new Map<string, string>();
      directContacts.forEach((c: { id: string; phone_number?: string | null }) => {
        const clean = String(c.phone_number || '').replace(/\D/g, '');
        phoneToContactMap.set(clean, c.id);
      });

      resolvedRecipients.forEach((r) => {
        if (!r.contactId && phoneToContactMap.has(r.phone)) {
          r.contactId = phoneToContactMap.get(r.phone);
        }
      });
    }
  }

  // Precedence Step 2: Process Contacts and Groups for any recipients not already added with custom row data
  const targetContactIds = new Set<string>(contactIds || []);
  if (groupIds && groupIds.length > 0) {
    const { data: gcData } = await db.from('group_contacts').select('contact_id').in('group_id', groupIds).eq('tenant_id', tenantId);
    gcData?.forEach((gc: { contact_id: string }) => targetContactIds.add(gc.contact_id));
  }

  const uniqueContactIds = Array.from(targetContactIds);
  if (uniqueContactIds.length > 0) {
    const { data: contacts } = await db.from('contacts').select('*').in('id', uniqueContactIds).eq('tenant_id', tenantId);
    (contacts || []).forEach((c: { id: string; name?: string | null; first_name?: string | null; phone_number?: string | null }) => {
      const cleanPhone = String(c.phone_number || '').replace(/\D/g, '');
      if (cleanPhone.length >= 7) {
        if (directPhonesSet.has(cleanPhone)) {
          // If already in directData, preserve the custom per-row variables but attach the real contactId
          resolvedRecipients.forEach((r) => {
            if (r.phone === cleanPhone && !r.contactId) {
              r.contactId = c.id;
            }
          });
        } else {
          // New contact not in directData, resolve variables from group/contact templateVariables
          directPhonesSet.add(cleanPhone);
          resolvedRecipients.push({
            contactId: c.id,
            phone: cleanPhone,
            variables: resolveContactVariables(c),
          });
        }
      }
    });
  }

  const campaignTemplate = campaign.templates as CampaignTemplateJoin;
  const templateRawContent = campaignTemplate?.content || '[Template Message]';

  const messagesToInsert: Array<Record<string, unknown> & { variables: unknown[] }> = resolvedRecipients.map((r) => {
    const resolvedContent = renderTemplateBody(templateRawContent, r.variables.map(String));
    return {
      tenant_id: tenantId,
      campaign_id: campaignId,
      contact_id: r.contactId || null,
      phone_number: r.phone,
      variables: r.variables || [],
      status: 'pending',
      direction: 'outbound',
      content: resolvedContent,
      message_type: 'template',
    };
  });

  if (messagesToInsert.length === 0) {
    console.warn(`[Campaign Worker] Campaign ${campaignId} has no target contacts.`);
    await db.from('campaigns').update({ status: 'completed', error: 'No contacts selected' }).eq('id', campaignId);
    return;
  }

  console.log(`[Campaign Worker] Batch inserting ${messagesToInsert.length} messages into database...`);

  // Insert in batches to avoid Supabase query payload limits
  const batchSize = 1000;
  const insertedMsgs: Array<{ id: string; phone_number: string; variables?: unknown[] | null }> = [];

  for (let i = 0; i < messagesToInsert.length; i += batchSize) {
    const batch = messagesToInsert.slice(i, i + batchSize);
    let { data, error: mErr } = await db.from('messages').insert(batch).select('id, phone_number, variables');
    
    if (mErr && mErr.message.includes('message_type')) {
      const fallback = batch.map((row) => {
        const copy = { ...row };
        delete copy.message_type;
        return copy;
      });
      const { data: retryData, error: retryErr } = await db.from('messages').insert(fallback).select('id, phone_number, variables');
      data = retryData;
      mErr = retryErr;
    }

    if (mErr) {
      console.error(`[Campaign Worker] Batch insert failed:`, mErr);
      await db.from('campaigns').update({ status: 'failed', error: mErr.message }).eq('id', campaignId);
      throw mErr;
    }
    if (data) {
      insertedMsgs.push(...(data as Array<{ id: string; phone_number: string; variables?: unknown[] | null }>));
    }
  }

  // Push individual message sending jobs to BullMQ message-queue in bulk
  const jobs = insertedMsgs.map((m, idx) => {
    const variables = Array.isArray(m.variables) ? m.variables : (messagesToInsert[idx]?.variables || []);
    
    return {
      name: 'send-whatsapp',
      data: {
        messageId: m.id,
        phone: m.phone_number,
        templateId: campaignTemplate?.name,
        templateLanguage: campaignTemplate?.language || 'en_US',
        params: variables.map((v) => ({ type: 'text', text: String(v) })),
        isDirectText: false
      }
    };
  });

  console.log(`[Campaign Worker] Queuing ${jobs.length} sending jobs into BullMQ...`);
  await messageQueue.addBulk(jobs);

  // Increment tenant daily template send quota by exact count
  await incrementUsage(tenantId, 'campaigns', jobs.length);

  // Keep campaign status as 'running' during active dispatch; messageWorker will update to completed/failed
  await db.from('campaigns').update({ status: 'running' }).eq('id', campaignId);
  await invalidateTenantCampaignsCache(tenantId, true);
  console.log(`[Campaign Worker] Campaign ${campaignId} queued ${jobs.length} messages into BullMQ.`);

}, {
  connection: workerConnection,
  lockDuration: 120000,
  stalledInterval: 60000,
  maxStalledCount: 3
});

campaignWorker.on('failed', async (job: Job | undefined, err: Error) => {
  if (!job) return;
  console.error(`❌ [Campaign Worker] Job ${job.id} failed:`, err.message);
  if (job.data?.campaignId) {
    await db.from('campaigns').update({ status: 'failed', error: err.message }).eq('id', job.data.campaignId);
  }
});

// ---------------------------------------------------------
// 2.8. Inbound Push Notification Worker (Decoupled Background Dispatch)
// ---------------------------------------------------------
const notificationWorker = new Worker('notification-queue', async (job: Job) => {
  const { tenantId, contactId, messageId, whatsappMessageId, senderName, senderPhone, messageText } = job.data;
  const effectiveMsgId = messageId || whatsappMessageId;
  console.log(`[Notification Worker] Processing push job ${job.id} for tenant ${tenantId}, msg=${effectiveMsgId}...`);

  await sendInboundMessagePushNotification({
    tenantId,
    contactId,
    messageId,
    whatsappMessageId,
    senderName,
    senderPhone,
    messageText,
  });
}, {
  connection: workerConnection,
  concurrency: 10,
});

notificationWorker.on('completed', (job: Job) => {
  console.log(`✅ [Notification Worker] Push job ${job.id} dispatched successfully.`);
});

notificationWorker.on('failed', (job: Job | undefined, err: Error) => {
  console.error(`❌ [Notification Worker] Push job ${job?.id} failed on attempt ${job?.attemptsMade}:`, err?.message || err);
});

// ---------------------------------------------------------
// 2.9. Outbound Developer Webhook Worker (Asynchronous Dispatch)
// ---------------------------------------------------------
const developerWebhookWorker = new Worker('developer-webhook-queue', async (job: Job) => {
  console.log(`[Developer Webhook Worker] Delivering webhook job ${job.id} (event: ${job.data.eventType}, endpoint: ${job.data.endpointId})...`);
  await deliverDeveloperWebhookJob(job.data);
}, {
  connection: workerConnection,
  concurrency: 5,
});

developerWebhookWorker.on('completed', (job: Job) => {
  console.log(`✅ [Developer Webhook Worker] Webhook ${job.id} delivered successfully.`);
});

developerWebhookWorker.on('failed', (job: Job | undefined, err: Error) => {
  console.error(`❌ [Developer Webhook Worker] Webhook ${job?.id} failed on attempt ${job?.attemptsMade}:`, err?.message || err);
});

// ---------------------------------------------------------
// 3. Startup Routines (Self-Healing & Backfill)
// ---------------------------------------------------------

/**
 * Resolves and saves content for old messages that show [Template Message].
 * Batches campaign lookups into a single query (avoids N+1 queries on startup).
 */
const backfillMissingContent = async () => {
  console.log('[Startup] Running content backfill for old messages...');
  try {
    const { data: messages, error: bError } = await db
      .from('messages')
      .select('id, tenant_id, campaign_id')
      .is('content', null)
      .eq('direction', 'outbound')
      .not('campaign_id', 'is', null)
      .order('created_at', { ascending: false })
      .limit(100);

    if (bError) throw bError;
    if (!messages || messages.length === 0) {
      console.log('[Startup] No messages found for backfill.');
      return;
    }

    const uniqueCampaignIds = Array.from(new Set(messages.map((m: { campaign_id?: string | null }) => m.campaign_id).filter((id): id is string => Boolean(id))));
    const { data: campaigns, error: cErr } = await db
      .from('campaigns')
      .select('id, templates(content)')
      .in('id', uniqueCampaignIds);

    if (cErr) throw cErr;

    const templateContentByCampaign = new Map<string, string>();
    for (const c of campaigns || []) {
      const content = (c.templates as CampaignTemplateJoin)?.content;
      if (content) templateContentByCampaign.set(c.id, content);
    }

    console.log(`[Startup] Resolving content for ${messages.length} messages across ${uniqueCampaignIds.length} campaigns...`);
    let count = 0;
    for (const msg of messages) {
      const resolvedContent = msg.campaign_id ? templateContentByCampaign.get(msg.campaign_id) : undefined;
      if (resolvedContent) {
        await db.from('messages').update({ content: resolvedContent }).eq('id', msg.id);
        count++;
      }
    }
    console.log(`✅ [Startup] Backfilled content for ${count}/${messages.length} messages.`);
  } catch (err) {
    console.error('❌ [Startup] Backfill failed:', err);
  }
};

const requeuePendingMessages = async () => {
  try {
    console.log('[Startup] Checking for stuck "pending" messages...');
    const { data: messages, error } = await db
      .from('messages')
      .select('*, campaigns(templates(name, language, content))')
      .eq('status', 'pending')
      .limit(100);

    if (error) throw error;
    if (!messages || messages.length === 0) {
      console.log('✅ [Startup] No stuck messages found.');
      return;
    }

    // Deduplicate against jobs already waiting/active/delayed in BullMQ so restarts never cause duplicate deliveries
    const existingJobs = await messageQueue.getJobs(['waiting', 'active', 'delayed']);
    const queuedMessageIds = new Set(
      existingJobs.map((j) => j?.data?.messageId).filter((id): id is string => typeof id === 'string')
    );
    const typedPending = messages as Array<{
      id: string;
      campaign_id?: string | null;
      phone_number: string;
      message_type?: string | null;
      media_path?: string | null;
      content?: string | null;
      template_name?: string | null;
      variables?: unknown[] | null;
      campaigns?: { templates?: CampaignTemplateJoin } | null;
    }>;
    const unqueuedMessages = typedPending.filter((msg) => !queuedMessageIds.has(msg.id));

    if (unqueuedMessages.length === 0) {
      console.log(`✅ [Startup] All ${messages.length} pending messages are already queued in BullMQ.`);
      return;
    }

    console.log(`[Startup] Re-queuing ${unqueuedMessages.length} unqueued pending messages (${messages.length - unqueuedMessages.length} already queued)...`);
    const jobs = unqueuedMessages.map((msg) => {
      const dbType = msg.message_type || '';
      const mediaPath = msg.media_path;
      const hasMediaPath = !!mediaPath;
      const isMedia = ['image', 'video', 'audio', 'document'].includes(dbType) || hasMediaPath;
      const tpl = msg.campaigns?.templates;
      const templateName = tpl?.name || msg.template_name;
      const isDirectText = !templateName && !msg.campaign_id && (!isMedia && (dbType === 'text' || !dbType));
      const vars = Array.isArray(msg.variables) ? msg.variables : [];

      return {
        name: 'send-whatsapp',
        data: {
          messageId: msg.id,
          phone: msg.phone_number,
          templateId: tpl?.name,
          templateLanguage: tpl?.language || 'en_US',
          params: vars.map((v) => ({ type: 'text', text: String(v) })),
          isDirectText,
          textContent: msg.content,
          isMedia,
          mediaType: isMedia ? (['image', 'video', 'audio', 'document'].includes(dbType) ? dbType : 'document') : null,
          mediaPath,
          caption: msg.content || '',
          fileName: msg.content || (mediaPath ? mediaPath.split('/').pop() : 'file')
        }
      };
    });

    await messageQueue.addBulk(jobs);
    console.log(`✅ [Startup] Successfully re-queued ${unqueuedMessages.length} messages.`);
  } catch (err) {
    console.error('❌ [Startup] Pending repair failed:', err);
  }
};

const STARTUP_RETRY_WINDOW_MS = 15 * 60 * 1000; // Only auto-retry jobs that failed within the last 15 minutes
const STARTUP_RETRY_MAX_JOBS = 50;

const retryFailedJobs = async () => {
  try {
    // Bound startup recovery so historical permanently-failed jobs retained by removeOnFail:false
    // do not trigger a massive retry storm on every worker restart (manual Retry Everything still handles them).
    const failedJobs = await messageQueue.getFailed(0, STARTUP_RETRY_MAX_JOBS - 1);
    const cutoff = Date.now() - STARTUP_RETRY_WINDOW_MS;
    const recentRecoverable = failedJobs.filter((job) => {
      const finishedAt = job.finishedOn || job.timestamp || 0;
      const maxAttempts = job.opts?.attempts || 3;
      return finishedAt >= cutoff && job.attemptsMade < maxAttempts;
    });

    if (recentRecoverable.length > 0) {
      console.log(`[Startup] Found ${recentRecoverable.length} recent recoverable failed jobs (out of ${failedJobs.length} inspected). Retrying...`);
      await Promise.all(recentRecoverable.map((job) => job.retry()));
      console.log(`✅ [Startup] Triggered retry for ${recentRecoverable.length} recent jobs.`);
    }
  } catch (err) {
    console.error('❌ [Startup] Failed to retry jobs:', err);
  }
};

const backfillInboundMedia = async () => {
  console.log('[Startup] Checking for pending inbound media to download...');
  try {
    const { data: messages, error } = await db
      .from('messages')
      .select('id, tenant_id, media_url, message_type, content')
      .eq('direction', 'inbound')
      .is('media_path', null)
      .not('media_url', 'is', null)
      .limit(50);

    if (error || !messages || messages.length === 0) {
      return;
    }

    console.log(`[Startup] Found ${messages.length} inbound media messages to download...`);
    const { downloadAndStoreMetaMedia } = await import('./src/lib/server/meta-media');

    for (const msg of messages) {
      if (!msg.media_url || !msg.tenant_id) continue;
      try {
        let filename = '';
        if (msg.content?.includes('[Document: ')) {
          filename = msg.content.replace('[Document: ', '').replace(']', '').trim();
        }
        const res = await downloadAndStoreMetaMedia({
          tenantId: msg.tenant_id,
          mediaId: msg.media_url,
          filename: filename || undefined,
        });

        if (res && res.filePath) {
          await db.from('messages').update({
            media_path: res.filePath,
            media_size_bytes: res.fileSize,
            error: null,
          }).eq('id', msg.id);
          console.log(`✅ [Startup] Backfilled inbound media for message ${msg.id}`);
        }
      } catch (mErr: unknown) {
        console.warn(`[Startup] Could not backfill media for msg ${msg.id}:`, mErr instanceof Error ? mErr.message : mErr);
      }
    }
  } catch (err) {
    console.error('[Startup] Inbound media backfill error:', err);
  }
};

// Start all routines
(async () => {
  await backfillMissingContent();
  await backfillInboundMedia();
  await requeuePendingMessages();
  await retryFailedJobs();
})();

console.log('🚀 PingStack Engine (Worker + Scheduler) is live.');
console.log(`[Config] Redis: ${redisUrl.split('@')[1] || redisUrl}`);

import { PLANS, getActivePlanType } from './src/lib/plans';

// ---------------------------------------------------------
// ---------------------------------------------------------
// 3. Message History & Storage TTL Data Retention Cleanup (Runs Daily at 03:00 UTC)
// ---------------------------------------------------------
cron.schedule('0 3 * * *', async () => {
  const startTime = Date.now();
  console.log(`[Data Retention] ========================================`);
  console.log(`[Data Retention] Starting automated message retention cleanup: ${new Date().toISOString()}`);
  
  try {
    // 1. Get all tenants to evaluate their plan-based retention period
    const { data: tenants, error: tErr } = await db.from('tenants').select('id, name, plan_type');
    if (tErr) {
      console.error('[Data Retention] Failed to fetch tenants for cleanup:', tErr);
      return;
    }
    if (!tenants || tenants.length === 0) return;

    for (const tenant of tenants) {
      const tenantStartTime = Date.now();
      const planType = getActivePlanType(tenant.plan_type);
      const plan = PLANS[planType];
      const retentionDays = plan.mediaRetentionDays || 30; // 30 days for Starter, 90 days for Growth

      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - retentionDays);
      const cutoffIso = cutoffDate.toISOString();

      try {
        // A. Find and delete expired media storage attachments
        const { data: oldMediaMessages } = await db.from('messages')
          .select('id, media_path, media_size_bytes')
          .eq('tenant_id', tenant.id)
          .not('media_path', 'is', null)
          .lte('created_at', cutoffIso);

        let freedBytes = 0;
        if (oldMediaMessages && oldMediaMessages.length > 0) {
          const typedOldMedia = oldMediaMessages as Array<{ media_path?: string | null; media_size_bytes?: number | string | null }>;
          const pathsToDelete = typedOldMedia.map((m) => m.media_path).filter((p): p is string => Boolean(p));
          freedBytes = typedOldMedia.reduce((acc, m) => acc + (Number(m.media_size_bytes) || 0), 0);

          if (pathsToDelete.length > 0) {
            const { error: storageError } = await db.storage.from('chat-media').remove(pathsToDelete);
            if (storageError) {
              console.warn(`[Data Retention] Storage media remove warning for tenant ${tenant.id}:`, storageError.message);
            }
          }

          // Decrement tenant storage tally
          if (freedBytes > 0) {
            const { data: t } = await db.from('tenants').select('storage_usage_bytes').eq('id', tenant.id).single();
            const currentUsage = Number(t?.storage_usage_bytes || 0);
            await db.from('tenants')
              .update({ storage_usage_bytes: Math.max(0, currentUsage - freedBytes) })
              .eq('id', tenant.id);
          }
        }

        // B. Authoritatively delete expired messages from Supabase messages table in batches
        let totalDeletedMessages = 0;
        const BATCH_SIZE = 500;
        let hasMore = true;

        while (hasMore) {
          // Select chunk of message IDs older than cutoff
          const { data: expiredChunk, error: fetchErr } = await db.from('messages')
            .select('id')
            .eq('tenant_id', tenant.id)
            .lte('created_at', cutoffIso)
            .limit(BATCH_SIZE);

          if (fetchErr) {
            console.error(`[Data Retention] Error fetching expired message chunk for tenant ${tenant.id}:`, fetchErr);
            break;
          }

          if (!expiredChunk || expiredChunk.length === 0) {
            hasMore = false;
            break;
          }

          const chunkIds = (expiredChunk as Array<{ id: string }>).map((m) => m.id);
          const { error: delErr } = await db.from('messages')
            .delete()
            .in('id', chunkIds)
            .eq('tenant_id', tenant.id);

          if (delErr) {
            console.error(`[Data Retention] Batch deletion error for tenant ${tenant.id}:`, delErr);
            break;
          }

          totalDeletedMessages += chunkIds.length;
          if (expiredChunk.length < BATCH_SIZE) {
            hasMore = false;
          }
        }

        const tenantDurationMs = Date.now() - tenantStartTime;
        if (totalDeletedMessages > 0 || freedBytes > 0) {
          console.log(`[Data Retention] Tenant ${tenant.id} (${planType.toUpperCase()} - ${retentionDays}d): Deleted ${totalDeletedMessages} expired messages, freed ${Math.round(freedBytes / 1024 / 1024)}MB media in ${tenantDurationMs}ms (Cutoff: ${cutoffIso})`);
        }
      } catch (tenantErr: unknown) {
        console.error(`[Data Retention] Error processing retention for tenant ${tenant.id}:`, tenantErr instanceof Error ? tenantErr.message : tenantErr);
      }
    }

    const totalDuration = Date.now() - startTime;
    console.log(`[Data Retention] Retention check complete for ${tenants.length} tenants in ${totalDuration}ms.`);
    console.log(`[Data Retention] ========================================`);
  } catch (err) {
    console.error('[Data Retention] Fatal Error during scheduled cleanup:', err);
  }
});

// ---------------------------------------------------------
// Graceful Shutdown Signal Handlers (SIGTERM / SIGINT)
// ---------------------------------------------------------
let isShuttingDown = false;

async function gracefulShutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n[Worker Shutdown] Received ${signal}. Starting graceful shutdown...`);

  try {
    // 1. Close BullMQ workers (waits for active jobs to complete, stops accepting new jobs)
    await Promise.all([
      worker.close(),
      campaignWorker.close(),
      notificationWorker.close(),
      developerWebhookWorker.close()
    ]);
    console.log('[Worker Shutdown] BullMQ Workers closed safely.');

    // 2. Close queues
    await Promise.all([
      messageQueue.close(),
      campaignQueue.close(),
      notificationQueue.close(),
      developerWebhookQueue.close(),
      deadLetterQueue.close()
    ]);
    console.log('[Worker Shutdown] BullMQ Queues closed safely.');

    // 3. Close Redis connection
    if (connection && connection.status === 'ready') {
      await connection.quit();
      console.log('[Worker Shutdown] Redis connection closed safely.');
    }

    console.log('[Worker Shutdown] Clean shutdown complete.');
    process.exit(0);
  } catch (err) {
    console.error('[Worker Shutdown] Error during graceful shutdown:', err);
    process.exit(1);
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

