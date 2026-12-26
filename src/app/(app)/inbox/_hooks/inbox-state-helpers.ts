const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ConversationMessage {
  id: string;
  contact_id?: string | null;
  phone_number?: string | null;
  direction?: string;
  status?: string;
  created_at: string;
  [key: string]: unknown;
}

export interface MessagesState {
  contactId: string | null;
  items: ConversationMessage[];
}

export function normalizePhoneDigits(value: string | null | undefined): string {
  if (!value) return '';
  return String(value).replace(/\D/g, '');
}

/**
 * Checks whether an incoming realtime message belongs to the currently active conversation.
 * Uses exact contact_id match when UUID, or normalized phone match against the active
 * conversation's actual phone number (never stripping letters from a UUID).
 */
export function messageMatchesConversation(
  message: { contact_id?: string | null; phone_number?: string | null },
  activeContactId: string | null,
  activeContactPhone?: string | null
): boolean {
  if (!activeContactId) return false;

  if (message.contact_id && message.contact_id === activeContactId) {
    return true;
  }

  const msgPhone = normalizePhoneDigits(message.phone_number);
  if (!msgPhone) return false;

  // If the active conversation ID is a non-UUID phone key (unknown-number conversation)
  if (!UUID_REGEX.test(activeContactId)) {
    const activeKeyDigits = normalizePhoneDigits(activeContactId);
    if (activeKeyDigits && activeKeyDigits === msgPhone) {
      return true;
    }
  }

  // Match against the active contact's actual phone number (handles unlinked messages for saved contacts)
  const activePhoneDigits = normalizePhoneDigits(activeContactPhone);
  if (activePhoneDigits && activePhoneDigits === msgPhone) {
    // If message already has a different contact_id UUID, do not misattribute it
    if (message.contact_id && message.contact_id !== activeContactId) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Verifies an async fetch/pagination/poll response still belongs to the active conversation
 * and latest request sequence before committing to state.
 */
export function isResponseCurrent(
  reqSeq: number,
  currentSeq: number,
  targetContactId: string,
  activeContactId: string | null
): boolean {
  return reqSeq === currentSeq && Boolean(activeContactId) && targetContactId === activeContactId;
}

/**
 * Safely merges a polling refresh (?limit=20) into existing conversation messages
 * without overwriting older paginated messages or leaking into another conversation.
 */
export function mergePolledMessages(
  prev: MessagesState,
  polledContactId: string,
  freshMessages: ConversationMessage[]
): MessagesState {
  if (prev.contactId !== polledContactId) {
    return prev;
  }
  if (prev.items.length === 0) {
    return { contactId: polledContactId, items: freshMessages };
  }

  const byId = new Map<string, ConversationMessage>();
  for (const msg of prev.items) {
    byId.set(msg.id, msg);
  }
  for (const fresh of freshMessages) {
    const existing = byId.get(fresh.id);
    byId.set(fresh.id, existing ? { ...existing, ...fresh } : fresh);
  }

  const merged = Array.from(byId.values()).sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
  );
  return { contactId: polledContactId, items: merged };
}

/**
 * Safely prepends paginated older messages ONLY if the target conversation is still active,
 * deduplicating by message ID.
 */
export function mergePaginatedMessages(
  prev: MessagesState,
  targetContactId: string,
  olderMessages: ConversationMessage[]
): MessagesState {
  if (prev.contactId !== targetContactId) {
    return prev;
  }
  const existingIds = new Set(prev.items.map((m) => m.id));
  const uniqueOlder = olderMessages.filter((m) => !existingIds.has(m.id));
  return {
    contactId: targetContactId,
    items: [...uniqueOlder, ...prev.items],
  };
}

export interface ConversationCursor {
  createdAt: string;
  id: string;
}

export interface ConversationLike {
  contact: { id: string; [key: string]: unknown };
  latestMessage?: { created_at?: string; [key: string]: unknown } | null;
  unreadCount?: number;
  assignment?: unknown;
  [key: string]: unknown;
}

function getConvTimestampMs(conv: ConversationLike): number {
  const raw = conv.latestMessage?.created_at;
  if (!raw) return 0;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Deterministic comparator matching server ordering:
 * Primary: latestMessage.created_at DESC
 * Secondary tie-breaker: contact.id DESC
 */
export function compareConversationsDesc<T extends ConversationLike>(a: T, b: T): number {
  const timeA = getConvTimestampMs(a);
  const timeB = getConvTimestampMs(b);
  if (timeB !== timeA) return timeB - timeA;
  const idA = String(a.contact?.id || '');
  const idB = String(b.contact?.id || '');
  if (idA === idB) return 0;
  return idB > idA ? 1 : -1;
}

/**
 * Merges a refreshed Page 1 polling payload into existing paginated conversations:
 * - Inserts/updates all fresh Page 1 conversations (so new messages appear at top immediately).
 * - Preserves already-loaded Page 2+ older conversations beyond the Page 1 timestamp window.
 * - Drops conversations that were within the Page 1 window but disappeared (deleted/reassigned).
 * - Deduplicates by contact.id and sorts deterministically.
 */
export function mergePolledConversations<T extends ConversationLike>(
  existing: T[],
  freshPage1: T[],
  pageSize: number
): T[] {
  if (freshPage1.length === 0) {
    return [];
  }

  const freshIds = new Set(freshPage1.map((c) => c.contact.id));
  const sortedFresh = [...freshPage1].sort(compareConversationsDesc);

  // If Page 1 returned fewer than pageSize items, it represents the entire authorized list
  if (sortedFresh.length < pageSize) {
    return sortedFresh;
  }

  const oldestFresh = sortedFresh[sortedFresh.length - 1];
  const oldestFreshMs = getConvTimestampMs(oldestFresh);
  const oldestFreshId = String(oldestFresh.contact.id || '');

  // Retain loaded Page 2+ items strictly older than the Page 1 boundary
  const retainedOlder = existing.filter((conv) => {
    if (freshIds.has(conv.contact.id)) return false;
    const ms = getConvTimestampMs(conv);
    if (ms < oldestFreshMs) return true;
    if (ms === oldestFreshMs && String(conv.contact.id || '') < oldestFreshId) return true;
    return false;
  });

  return [...sortedFresh, ...retainedOlder].sort(compareConversationsDesc);
}

/**
 * Appends next-page conversations deduplicated by contact.id and sorted deterministically.
 */
export function appendPaginatedConversations<T extends ConversationLike>(
  existing: T[],
  nextPage: T[]
): T[] {
  if (nextPage.length === 0) return existing;
  const byId = new Map<string, T>();
  for (const conv of existing) {
    byId.set(conv.contact.id, conv);
  }
  for (const conv of nextPage) {
    if (!byId.has(conv.contact.id)) {
      byId.set(conv.contact.id, conv);
    }
  }
  return Array.from(byId.values()).sort(compareConversationsDesc);
}

/**
 * Prevents a stale conversations poll (started before a confirmed mark-as-read completed)
 * from resurrecting unreadCount > 0 on a conversation the user already read.
 */
export function resolvePolledUnreadCount(
  contactId: string,
  serverUnreadCount: number,
  pollStartedAt: number,
  confirmedReadAtMap: Map<string, number>,
  inFlightReads: Set<string>
): number {
  if (inFlightReads.has(contactId)) {
    return 0;
  }
  const confirmedAt = confirmedReadAtMap.get(contactId);
  if (confirmedAt && confirmedAt >= pollStartedAt) {
    return 0;
  }
  return serverUnreadCount;
}
