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
