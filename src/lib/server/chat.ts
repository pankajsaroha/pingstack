import { dbAdmin as db } from '@/lib/db';
import type { Conversation, ConversationAssignment, Message } from '@/types';
import { getUserWorkspaceAuthServer, getConversationAssignmentsServer } from '@/lib/server/teams';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_CONVERSATIONS_LIMIT = 30;
const MAX_CONVERSATIONS_LIMIT = 100;
const POSTGREST_CHUNK_SIZE = 1000;
const ACTIVE_CHECK_BATCH_SIZE = 40;
const MAX_UNLINKED_SCAN = 500;

export interface ConversationCursor {
  createdAt: string;
  id: string;
}

export interface ConversationsPageOptions {
  tenantId: string;
  userId?: string;
  teamId?: string | null;
  limit?: number;
  cursor?: ConversationCursor | null;
}

export interface ConversationsPageResult {
  conversations: Conversation[];
  hasMore: boolean;
  nextCursor: ConversationCursor | null;
  status: 'ok' | 'unauthorized' | 'forbidden';
  errorMessage?: string;
}

interface RawMessageRow {
  id: string;
  tenant_id?: string;
  contact_id?: string | null;
  phone_number?: string | null;
  content?: string | null;
  direction?: string;
  status?: string;
  created_at: string;
  campaign_id?: string | null;
  [key: string]: unknown;
}

interface RawContactRow {
  id: string;
  tenant_id?: string;
  name?: string;
  phone_number?: string;
  created_at?: string;
  last_received_at?: string | null;
  avatar_url?: string | null;
  [key: string]: unknown;
}

function toTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function normalizePhoneDigits(raw: string | null | undefined): string {
  return String(raw || '').replace(/\D/g, '');
}

/**
 * Deterministic comparator for descending conversation order:
 * Primary: latestMessage.created_at DESC
 * Secondary tie-breaker: contact.id DESC (stable across equal timestamps)
 */
export function compareConversationsDesc(a: Conversation, b: Conversation): number {
  const timeA = toTimestampMs(a.latestMessage?.created_at);
  const timeB = toTimestampMs(b.latestMessage?.created_at);
  if (timeB !== timeA) return timeB - timeA;
  const idA = String(a.contact?.id || '');
  const idB = String(b.contact?.id || '');
  if (idA === idB) return 0;
  return idB > idA ? 1 : -1;
}

/**
 * Returns true if conversation `conv` falls strictly AFTER `cursor` in descending order.
 * Guarantees zero skipped or duplicate rows when multiple conversations share identical timestamps.
 */
export function isConversationAfterCursor(
  conv: Conversation,
  cursor: ConversationCursor
): boolean {
  const convMs = toTimestampMs(conv.latestMessage?.created_at);
  const cursorMs = toTimestampMs(cursor.createdAt);
  if (convMs < cursorMs) return true;
  if (convMs > cursorMs) return false;
  return String(conv.contact?.id || '') < String(cursor.id);
}

function isMessageNewer(candidate: RawMessageRow, existing: RawMessageRow): boolean {
  const candMs = toTimestampMs(candidate.created_at);
  const existMs = toTimestampMs(existing.created_at);
  if (candMs !== existMs) return candMs > existMs;
  return String(candidate.id || '') > String(existing.id || '');
}

function isMissingRelationError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table') ||
    msg.includes('schema cache')
  );
}

/**
 * Primary linked-conversation loader:
 * 1. Queries `active_conversation_contacts_view` (1 distinct row per active contact — excludes
 *    campaign-only broadcast recipients so a 10,000-recipient broadcast can NEVER crowd out real
 *    Inbox conversations).
 * 2. Fetches `conversations_view` rows strictly for those active contact IDs in bounded batches.
 * 3. Pre-migration fallback: if `active_conversation_contacts_view` is not yet deployed, scans
 *    `conversations_view` in deterministic chunks and verifies active contacts via batched queries.
 */
async function fetchActiveLinkedConversations(
  tenantId: string,
  cursor: ConversationCursor | null
): Promise<{ linkedMessages: RawMessageRow[]; activeContactIds: Set<string> }> {
  if (!db) return { linkedMessages: [], activeContactIds: new Set() };

  // Step 1: Try per-contact distinct active_conversation_contacts_view (post-migration fast path)
  const activeIds = new Set<string>();
  let fallbackRequired = false;
  let offset = 0;

  while (true) {
    const { data, error } = await db
      .from('active_conversation_contacts_view')
      .select('contact_id')
      .eq('tenant_id', tenantId)
      .order('last_active_at', { ascending: false })
      .order('contact_id', { ascending: false })
      .range(offset, offset + POSTGREST_CHUNK_SIZE - 1);

    if (error) {
      if (isMissingRelationError(error)) {
        fallbackRequired = true;
        break;
      }
      throw new Error(`[fetchActiveLinkedConversations] active_conversation_contacts_view failed: ${error.message}`);
    }

    const rows = (data || []) as Array<{ contact_id?: string | null }>;
    for (const row of rows) {
      if (row.contact_id) activeIds.add(row.contact_id);
    }
    if (rows.length < POSTGREST_CHUNK_SIZE) break;
    offset += rows.length;
  }

  if (!fallbackRequired) {
    if (activeIds.size === 0) {
      return { linkedMessages: [], activeContactIds: activeIds };
    }

    const activeList = Array.from(activeIds);
    const linkedMessages: RawMessageRow[] = [];

    // Fetch latest message from conversations_view strictly for verified active contacts
    const batches: Promise<void>[] = [];
    for (let i = 0; i < activeList.length; i += ACTIVE_CHECK_BATCH_SIZE) {
      const batch = activeList.slice(i, i + ACTIVE_CHECK_BATCH_SIZE);
      batches.push(
        (async () => {
          let query = db!
            .from('conversations_view')
            .select('*')
            .eq('tenant_id', tenantId)
            .in('contact_id', batch);

          if (cursor?.createdAt) {
            query = query.lte('created_at', cursor.createdAt);
          }

          const { data, error } = await query
            .order('created_at', { ascending: false })
            .order('contact_id', { ascending: false });

          if (error) {
            throw new Error(`[fetchActiveLinkedConversations] conversations_view batch failed: ${error.message}`);
          }
          if (data && data.length > 0) {
            linkedMessages.push(...(data as RawMessageRow[]));
          }
        })()
      );
    }

    await Promise.all(batches);
    return { linkedMessages, activeContactIds: activeIds };
  }

  // Step 2: Pre-migration fallback — chunked conversations_view scan + non-truncating active check
  const linkedMessages = await fetchLinkedConversationRows(tenantId, cursor, 5000);
  const resolvedActiveIds = await resolveActiveContactIds(tenantId, linkedMessages);
  return { linkedMessages, activeContactIds: resolvedActiveIds };
}
async function fetchLinkedConversationRows(
  tenantId: string,
  cursor: ConversationCursor | null,
  targetRowCap: number
): Promise<RawMessageRow[]> {
  if (!db) return [];

  const collected: RawMessageRow[] = [];
  let offset = 0;

  while (collected.length < targetRowCap) {
    const chunkLimit = Math.min(POSTGREST_CHUNK_SIZE, targetRowCap - collected.length);
    let query = db
      .from('conversations_view')
      .select('*')
      .eq('tenant_id', tenantId)
      .not('contact_id', 'is', null);

    // Narrow scan when paginating older conversations (inclusive on equal timestamp for tie-break safety)
    if (cursor?.createdAt) {
      query = query.lte('created_at', cursor.createdAt);
    }

    const { data, error } = await query
      .order('created_at', { ascending: false })
      .order('contact_id', { ascending: false })
      .range(offset, offset + chunkLimit - 1);

    if (error) {
      throw new Error(`[getConversationsPageServer] conversations_view query failed: ${error.message}`);
    }

    const rows = (data || []) as RawMessageRow[];
    if (rows.length === 0) break;
    collected.push(...rows);
    if (rows.length < chunkLimit) break;
    offset += rows.length;
  }

  return collected;
}

/**
 * Discovers which linked contacts are eligible for Inbox display (at least one inbound reply
 * OR direct 1:1 non-campaign message). Excludes campaign-only outbound broadcasts until replied.
 *
 * Avoids PostgREST's implicit 1,000-row raw-message truncation:
 * 1. Fast-path: contacts whose latest message in `conversations_view` is already `direction === 'inbound'`
 *    are immediately eligible without an extra DB lookup.
 * 2. Primary DB path: queries `active_conversation_contacts_view` (1 distinct row per active contact).
 * 3. Pre-migration fallback: if `active_conversation_contacts_view` is not yet deployed, verifies
 *    outbound-latest candidates in bounded batches with deterministic chunking and explicit error checks.
 */
async function resolveActiveContactIds(
  tenantId: string,
  linkedMessages: RawMessageRow[]
): Promise<Set<string>> {
  const activeIds = new Set<string>();
  if (!db || linkedMessages.length === 0) return activeIds;

  const outboundCandidates: string[] = [];
  for (const m of linkedMessages) {
    if (!m.contact_id) continue;
    if (m.direction === 'inbound') {
      activeIds.add(m.contact_id);
    } else {
      outboundCandidates.push(m.contact_id);
    }
  }

  const uniqueOutboundCandidates = Array.from(new Set(outboundCandidates)).filter(
    (id) => !activeIds.has(id)
  );
  if (uniqueOutboundCandidates.length === 0) {
    return activeIds;
  }

  // Primary path: query per-contact distinct view (1 row per active contact) in bounded batches
  let fallbackRequired = false;
  for (let i = 0; i < uniqueOutboundCandidates.length; i += ACTIVE_CHECK_BATCH_SIZE) {
    const batch = uniqueOutboundCandidates.slice(i, i + ACTIVE_CHECK_BATCH_SIZE);
    const { data, error } = await db
      .from('active_conversation_contacts_view')
      .select('contact_id')
      .eq('tenant_id', tenantId)
      .in('contact_id', batch);

    if (error) {
      if (isMissingRelationError(error)) {
        fallbackRequired = true;
        break;
      }
      throw new Error(`[resolveActiveContactIds] active_conversation_contacts_view failed: ${error.message}`);
    }

    for (const row of (data || []) as Array<{ contact_id?: string | null }>) {
      if (row.contact_id) activeIds.add(row.contact_id);
    }
  }

  if (!fallbackRequired) {
    return activeIds;
  }

  // Pre-migration fallback: check each outbound candidate batch in chunked pages so >1,000 raw
  // messages across the tenant can never silently drop an eligible active contact.
  for (let i = 0; i < uniqueOutboundCandidates.length; i += ACTIVE_CHECK_BATCH_SIZE) {
    const batch = uniqueOutboundCandidates.slice(i, i + ACTIVE_CHECK_BATCH_SIZE);
    const remaining = new Set(batch);
    let offset = 0;

    while (remaining.size > 0) {
      const { data, error } = await db
        .from('messages')
        .select('contact_id')
        .eq('tenant_id', tenantId)
        .in('contact_id', Array.from(remaining))
        .or('direction.eq.inbound,campaign_id.is.null')
        .order('created_at', { ascending: false })
        .range(offset, offset + POSTGREST_CHUNK_SIZE - 1);

      if (error) {
        throw new Error(`[resolveActiveContactIds] fallback messages query failed: ${error.message}`);
      }

      const rows = (data || []) as Array<{ contact_id?: string | null }>;
      if (rows.length === 0) break;

      let newlyFound = 0;
      for (const row of rows) {
        if (row.contact_id && remaining.has(row.contact_id)) {
          activeIds.add(row.contact_id);
          remaining.delete(row.contact_id);
          newlyFound += 1;
        }
      }

      if (rows.length < POSTGREST_CHUNK_SIZE) break;
      // When remaining shrunk, reset offset to 0 on the smaller `.in()` filter; otherwise advance offset
      offset = newlyFound > 0 ? 0 : offset + rows.length;
    }
  }

  return activeIds;
}

/**
 * Fetches contacts matching linked UUIDs and/or unlinked phone numbers without auto-creating contacts.
 * Batches `.in()` / `.or()` clauses so large lists never exceed PostgREST URL limits.
 */
async function fetchContactsForConversations(
  tenantId: string,
  contactIds: string[],
  cleanPhones: string[]
): Promise<RawContactRow[]> {
  if (!db) return [];
  const byId = new Map<string, RawContactRow>();

  const idBatches: Promise<void>[] = [];
  for (let i = 0; i < contactIds.length; i += ACTIVE_CHECK_BATCH_SIZE) {
    const batch = contactIds.slice(i, i + ACTIVE_CHECK_BATCH_SIZE);
    idBatches.push(
      (async () => {
        const { data, error } = await db!
          .from('contacts')
          .select('*')
          .eq('tenant_id', tenantId)
          .in('id', batch);
        if (error) {
          throw new Error(`[fetchContactsForConversations] contacts by id failed: ${error.message}`);
        }
        for (const row of (data || []) as RawContactRow[]) {
          if (row.id) byId.set(row.id, row);
        }
      })()
    );
  }

  const phoneBatches: Promise<void>[] = [];
  for (let i = 0; i < cleanPhones.length; i += 25) {
    const batch = cleanPhones.slice(i, i + 25);
    const phoneFilter = batch.map((p) => `phone_number.eq.${p},phone_number.eq.+${p}`).join(',');
    phoneBatches.push(
      (async () => {
        const { data, error } = await db!
          .from('contacts')
          .select('*')
          .eq('tenant_id', tenantId)
          .or(phoneFilter);
        if (error) {
          throw new Error(`[fetchContactsForConversations] contacts by phone failed: ${error.message}`);
        }
        for (const row of (data || []) as RawContactRow[]) {
          if (row.id) byId.set(row.id, row);
        }
      })()
    );
  }

  await Promise.all([...idBatches, ...phoneBatches]);
  return Array.from(byId.values());
}

/**
 * Pre-fetch initial messages for the active conversation during SSR.
 * Safely handles both saved-contact UUIDs and unknown-number phone IDs (no Postgres 22P02 UUID errors).
 */
export async function getInitialMessagesServer(
  tenantId: string,
  contactId: string,
  limit: number = 20
): Promise<Message[]> {
  if (!db || !tenantId || !contactId) return [];
  try {
    const isUuid = UUID_REGEX.test(contactId);
    let contact: { id: string; phone_number?: string | null } | null = null;

    if (isUuid) {
      const { data } = await db
        .from('contacts')
        .select('id, phone_number')
        .eq('id', contactId)
        .eq('tenant_id', tenantId)
        .maybeSingle();
      contact = data as { id: string; phone_number?: string | null } | null;
    } else {
      const cleanId = normalizePhoneDigits(contactId);
      const variants = Array.from(new Set([contactId, cleanId, cleanId ? `+${cleanId}` : ''].filter(Boolean)));
      if (variants.length > 0) {
        const { data } = await db
          .from('contacts')
          .select('id, phone_number')
          .eq('tenant_id', tenantId)
          .or(variants.map((p) => `phone_number.eq.${p}`).join(','))
          .maybeSingle();
        contact = data as { id: string; phone_number?: string | null } | null;
      }
    }

    const phoneVariants: string[] = [];
    const targetPhone = contact?.phone_number || (!isUuid ? contactId : '');
    if (targetPhone) {
      const raw = String(targetPhone).trim();
      const clean = normalizePhoneDigits(raw);
      if (raw) phoneVariants.push(raw);
      if (clean && clean !== raw) phoneVariants.push(clean);
      if (clean) phoneVariants.push(`+${clean}`);
    }

    let query = db
      .from('messages')
      .select('*')
      .eq('tenant_id', tenantId);

    const orConditions: string[] = [];
    if (contact?.id) {
      orConditions.push(`contact_id.eq.${contact.id}`);
    }
    if (isUuid && contactId !== contact?.id) {
      orConditions.push(`contact_id.eq.${contactId}`);
    }
    for (const p of Array.from(new Set(phoneVariants))) {
      orConditions.push(`phone_number.eq.${p}`);
    }

    if (orConditions.length > 0) {
      query = query.or(Array.from(new Set(orConditions)).join(','));
    } else if (isUuid) {
      query = query.eq('contact_id', contactId);
    } else {
      return [];
    }

    const { data, error } = await query
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error || !data) return [];

    // Auto-heal unlinked messages for this saved contact in background
    if (contact && data.length > 0) {
      const unlinkedIds = (data as RawMessageRow[]).filter((m) => !m.contact_id).map((m) => m.id);
      if (unlinkedIds.length > 0) {
        void db.from('messages').update({ contact_id: contact.id }).in('id', unlinkedIds).then(() => {}, () => {});
      }
    }

    return (data as Message[]).reverse();
  } catch (err) {
    console.error('[getInitialMessagesServer] error:', err);
    return [];
  }
}

/**
 * Unified, tenant-isolated, RBAC-enforced, deterministically paginated conversation loader
 * shared by both Inbox SSR (`inbox/page.tsx`) and `GET /api/chat/conversations`.
 *
 * Guarantees identical ordering and inclusion between SSR and client polling:
 * - Includes eligible linked-contact conversations (excluding campaign-only outbound until replied).
 * - Includes eligible unlinked conversations (`contact_id IS NULL`) and merges unlinked inbound
 *   messages onto matching saved contacts when newer — without ever auto-creating contacts.
 * - Uses unified `getUserWorkspaceAuthServer()` for fail-closed workspace & team RBAC.
 * - Uses composite cursor `(createdAt, id)` for deterministic pagination across equal timestamps.
 */
export async function getConversationsPageServer(
  options: ConversationsPageOptions
): Promise<ConversationsPageResult> {
  const {
    tenantId,
    userId,
    teamId = null,
    limit: rawLimit = DEFAULT_CONVERSATIONS_LIMIT,
    cursor = null,
  } = options;

  const limit = Math.max(1, Math.min(MAX_CONVERSATIONS_LIMIT, Math.floor(rawLimit || DEFAULT_CONVERSATIONS_LIMIT)));

  if (!tenantId || !userId) {
    return {
      conversations: [],
      hasMore: false,
      nextCursor: null,
      status: 'unauthorized',
      errorMessage: 'Unauthorized: Missing tenant or user identity',
    };
  }

  if (!db) {
    return {
      conversations: [],
      hasMore: false,
      nextCursor: null,
      status: 'ok',
    };
  }

  // 1. Enforce unified workspace & team RBAC BEFORE loading tenant conversations
  const auth = await getUserWorkspaceAuthServer(userId, tenantId);
  if (!auth.isAuthorized || !auth.permissions.inbox_view) {
    return {
      conversations: [],
      hasMore: false,
      nextCursor: null,
      status: 'forbidden',
      errorMessage: 'Forbidden: You do not have permission to view inbox conversations.',
    };
  }

  const isWorkspaceAdmin = auth.isWorkspaceAdmin;
  const userTeamIds = auth.userTeamIds;

  if (teamId && !isWorkspaceAdmin && !userTeamIds.includes(teamId)) {
    return {
      conversations: [],
      hasMore: false,
      nextCursor: null,
      status: 'forbidden',
      errorMessage: 'Forbidden: You do not have access to this team.',
    };
  }

  // 2. Round 1 (Parallel): active linked conversations, unlinked eligible messages, linked unread counts, unlinked unread messages
  let unlinkedQuery = db
    .from('messages')
    .select('*')
    .eq('tenant_id', tenantId)
    .is('contact_id', null)
    .or('direction.eq.inbound,campaign_id.is.null');

  if (cursor?.createdAt) {
    unlinkedQuery = unlinkedQuery.lte('created_at', cursor.createdAt);
  }

  const [linkedResult, unlinkedRes, unreadCountsRes, unlinkedUnreadRes] = await Promise.all([
    fetchActiveLinkedConversations(tenantId, cursor),
    unlinkedQuery
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(MAX_UNLINKED_SCAN),
    db.from('unread_counts_view').select('*').eq('tenant_id', tenantId),
    db
      .from('messages')
      .select('contact_id, phone_number')
      .eq('tenant_id', tenantId)
      .eq('direction', 'inbound')
      .eq('status', 'received')
      .is('contact_id', null),
  ]);

  const { linkedMessages, activeContactIds } = linkedResult;

  if (unlinkedRes.error) {
    throw new Error(`[getConversationsPageServer] unlinked messages query failed: ${unlinkedRes.error.message}`);
  }
  if (unreadCountsRes.error) {
    console.warn('[getConversationsPageServer] unread_counts_view warning:', unreadCountsRes.error.message);
  }
  if (unlinkedUnreadRes.error) {
    console.warn('[getConversationsPageServer] unlinked unread warning:', unlinkedUnreadRes.error.message);
  }

  const unlinkedMessages = (unlinkedRes.data || []) as RawMessageRow[];
  const unreadCounts = (unreadCountsRes.data || []) as Array<{ contact_id?: string | null; unread_count?: number }>;
  const unlinkedUnreadRows = (unlinkedUnreadRes.data || []) as Array<{ contact_id?: string | null; phone_number?: string | null }>;

  const candidateContactIds = Array.from(
    new Set(linkedMessages.map((m) => m.contact_id).filter((id): id is string => Boolean(id)))
  );
  const unlinkedCleanPhones = Array.from(
    new Set(
      [...unlinkedMessages, ...unlinkedUnreadRows]
        .map((m) => normalizePhoneDigits(m.phone_number))
        .filter(Boolean)
    )
  );
  const candidateContactIdSet = new Set(candidateContactIds);

  // 3. Round 2 (Parallel): contacts lookup (never auto-creates) + batched UUID-safe conversation assignments
  let assignmentsMap = new Map<string, ConversationAssignment>();
  let assignmentsLookupError: Error | null = null;

  const [contacts] = await Promise.all([
    fetchContactsForConversations(tenantId, candidateContactIds, unlinkedCleanPhones),
    candidateContactIds.length > 0
      ? getConversationAssignmentsServer(tenantId, candidateContactIds)
          .then((map) => {
            assignmentsMap = map;
          })
          .catch((err: unknown) => {
            assignmentsLookupError = err instanceof Error ? err : new Error(String(err));
            console.error('[getConversationsPageServer] assignment lookup failed:', assignmentsLookupError.message);
          })
      : Promise.resolve(),
  ]);

  // If unlinked messages matched saved contact UUIDs not already in candidateContactIds,
  // also verify their assignments so Team Member restrictions apply consistently.
  const extraMatchedContactIds = contacts
    .map((c) => c.id)
    .filter((id) => Boolean(id) && !candidateContactIdSet.has(id));

  if (!assignmentsLookupError && extraMatchedContactIds.length > 0) {
    try {
      const extraAssignments = await getConversationAssignmentsServer(tenantId, extraMatchedContactIds);
      for (const [contactId, assignment] of extraAssignments.entries()) {
        assignmentsMap.set(contactId, assignment);
      }
    } catch (err: unknown) {
      assignmentsLookupError = err instanceof Error ? err : new Error(String(err));
      console.error('[getConversationsPageServer] extra assignment lookup failed:', assignmentsLookupError.message);
    }
  }

  // Fail-closed for non-admin Team Members (or explicit teamId filter):
  // NEVER interpret an assignment lookup failure as the Unassigned queue.
  if (assignmentsLookupError && (!isWorkspaceAdmin || Boolean(teamId))) {
    throw assignmentsLookupError;
  }

  // Index contacts by UUID and normalized phone (never auto-creating contacts)
  const contactMap = new Map<string, RawContactRow>();
  const contactByPhone = new Map<string, RawContactRow>();
  for (const c of contacts) {
    contactMap.set(c.id, c);
    if (c.phone_number) {
      const clean = normalizePhoneDigits(c.phone_number);
      if (clean) contactByPhone.set(clean, c);
      contactByPhone.set(c.phone_number, c);
    }
  }

  // Aggregate unread counts accurately across linked (unread_counts_view) AND unlinked (contact_id IS NULL) messages
  const unreadCountMap = new Map<string, number>();
  for (const u of unreadCounts) {
    if (u.contact_id) {
      unreadCountMap.set(u.contact_id, Number(u.unread_count || 0));
    }
  }
  for (const m of unlinkedUnreadRows) {
    const cleanPhone = normalizePhoneDigits(m.phone_number);
    if (!cleanPhone) continue;
    const matchedContact = contactByPhone.get(cleanPhone);
    const key = matchedContact ? matchedContact.id : cleanPhone;
    unreadCountMap.set(key, (unreadCountMap.get(key) || 0) + 1);
  }

  // 4. Canonical merge of linked & unlinked conversations
  const convMap = new Map<string, { latestMessage: RawMessageRow; contact: RawContactRow & { isSavedContact?: boolean } }>();

  // 4a. Linked conversations (only active contacts — campaign-only broadcasts excluded until reply)
  for (const m of linkedMessages) {
    if (!m.contact_id) continue;
    if (!activeContactIds.has(m.contact_id)) continue;

    const contact = contactMap.get(m.contact_id) || {
      id: m.contact_id,
      tenant_id: tenantId,
      phone_number: m.phone_number || '',
      name: 'Client ' + m.contact_id.slice(-4),
      created_at: m.created_at,
    };

    const existing = convMap.get(m.contact_id);
    if (!existing || isMessageNewer(m, existing.latestMessage)) {
      convMap.set(m.contact_id, { latestMessage: m, contact });
    }
  }

  // 4b. Unlinked eligible messages (`contact_id IS NULL`): merge into saved contact by phone or keep as unknown sender
  for (const m of unlinkedMessages) {
    if (!m.phone_number) continue;
    const cleanPhone = normalizePhoneDigits(m.phone_number);
    const existingContact = (cleanPhone ? contactByPhone.get(cleanPhone) : null) || contactByPhone.get(m.phone_number) || null;

    if (existingContact) {
      const existing = convMap.get(existingContact.id);
      if (!existing) {
        convMap.set(existingContact.id, {
          latestMessage: m,
          contact: existingContact,
        });
      } else if (isMessageNewer(m, existing.latestMessage)) {
        existing.latestMessage = m;
      }
    } else {
      const convKey = cleanPhone || m.phone_number;
      const existing = convMap.get(convKey);
      if (!existing) {
        convMap.set(convKey, {
          latestMessage: m,
          contact: {
            id: convKey,
            tenant_id: tenantId,
            phone_number: m.phone_number,
            name: m.phone_number,
            created_at: m.created_at,
            isSavedContact: false,
          },
        });
      } else if (isMessageNewer(m, existing.latestMessage)) {
        existing.latestMessage = m;
      }
    }
  }

  // 5. Attach unread counts & assignments, enforce Team Member visibility, sort deterministically
  const authorizedSorted: Conversation[] = Array.from(convMap.values())
    .map(({ contact, latestMessage }) => {
      const cleanPhone = normalizePhoneDigits(contact.phone_number);
      const unreadCount =
        unreadCountMap.get(contact.id) ??
        (cleanPhone ? unreadCountMap.get(cleanPhone) : undefined) ??
        0;
      const assignment =
        assignmentsMap.get(contact.id) ||
        (cleanPhone ? assignmentsMap.get(cleanPhone) : null) ||
        null;

      return {
        contact: contact as Conversation['contact'],
        latestMessage: latestMessage as unknown as Message,
        unreadCount,
        assignment,
      };
    })
    .filter((conv) => {
      const a = conv.assignment;

      if (teamId) {
        return a?.team_id === teamId;
      }

      if (isWorkspaceAdmin) return true;

      if (a && a.team_id) {
        const isAssignedToUser = a.assigned_user_id === userId;
        const isInAssignedTeam = userTeamIds.includes(a.team_id);
        return isAssignedToUser || isInAssignedTeam;
      }

      if (a && a.assigned_user_id && !a.team_id) {
        return a.assigned_user_id === userId;
      }

      // Unassigned queue is accessible to workspace members
      return true;
    })
    .sort(compareConversationsDesc);

  // 6. Apply composite cursor filter for deterministic pagination across equal timestamps
  const afterCursor = cursor
    ? authorizedSorted.filter((conv) => isConversationAfterCursor(conv, cursor))
    : authorizedSorted;

  const pageSlice = afterCursor.slice(0, limit);
  const hasMore = afterCursor.length > limit;
  const lastItem = pageSlice.length > 0 ? pageSlice[pageSlice.length - 1] : null;
  const nextCursor: ConversationCursor | null =
    hasMore && lastItem?.latestMessage?.created_at
      ? {
          createdAt: lastItem.latestMessage.created_at,
          id: lastItem.contact.id,
        }
      : null;

  return {
    conversations: pageSlice,
    hasMore,
    nextCursor,
    status: 'ok',
  };
}

/**
 * Backwards-compatible wrapper returning the first page of conversations.
 */
export async function getConversationsServer(
  tenantId: string,
  userId?: string,
  teamId?: string,
  limit: number = DEFAULT_CONVERSATIONS_LIMIT
): Promise<Conversation[]> {
  try {
    const result = await getConversationsPageServer({
      tenantId,
      userId,
      teamId: teamId || null,
      limit,
    });
    return result.conversations;
  } catch (err) {
    console.error('[getConversationsServer] error:', err);
    return [];
  }
}
