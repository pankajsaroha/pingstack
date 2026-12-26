'use client';

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { dbPublic } from '@/lib/db';
import { getRealtimeToken } from '@/lib/realtime-token';
import { isFeatureAllowedForPlan } from '@/lib/plans';
import {
  type ConversationCursor,
  type ConversationLike,
  type ConversationMessage,
  type MessagesState,
  appendPaginatedConversations,
  compareConversationsDesc,
  isResponseCurrent,
  mergePaginatedMessages,
  mergePolledConversations,
  mergePolledMessages,
  messageMatchesConversation,
  normalizePhoneDigits,
  resolvePolledUnreadCount,
} from './inbox-state-helpers';

const CONVERSATIONS_PAGE_SIZE = 30;

interface UseInboxDataProps {
  initialConversations: any[];
  initialHasMoreConversations?: boolean;
  initialNextConversationsCursor?: ConversationCursor | null;
  initialMessages?: any[];
  hasStreamedInitialMessages?: boolean;
  initialContacts: any[];
  initialTemplates: any[];
  initialTeams?: any[];
  initialMembers?: any[];
  teamsEnabled?: boolean;
  tenant: any;
}

export function useInboxData({
  initialConversations,
  initialHasMoreConversations = false,
  initialNextConversationsCursor = null,
  initialMessages = [],
  hasStreamedInitialMessages = false,
  initialContacts,
  initialTemplates,
  initialTeams = [],
  initialMembers = [],
  teamsEnabled,
  tenant,
}: UseInboxDataProps) {
  const initialContactId = initialConversations.length > 0 ? initialConversations[0].contact.id : null;

  // ── Data states ──────────────────────────────────────────────────
  const [conversations, setConversations] = useState<any[]>(initialConversations);
  const [allContacts, setAllContacts] = useState<any[]>(initialContacts);
  // Conversation-bound messages state: messages are always paired with the exact contactId they belong to
  const [messagesState, setMessagesState] = useState<MessagesState>({
    contactId: initialContactId,
    items: initialMessages,
  });
  const [templates, setTemplates] = useState<any[]>(initialTemplates);
  const [teams, setTeams] = useState<any[]>(initialTeams);
  const [members, setMembers] = useState<any[]>(initialMembers);

  // ── Team & Assignment Filter states ─────────────────────────────
  const [activeFilter, setActiveFilter] = useState<'all' | 'mine' | 'unassigned' | 'team'>('all');
  const [activeTeamId, setActiveTeamId] = useState<string | null>(null);

  // ── UI states ────────────────────────────────────────────────────
  const [loading, setLoading] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(
    Boolean(hasStreamedInitialMessages && initialContactId && initialMessages.length === 0)
  );
  const [loadingMoreConversations, setLoadingMoreConversations] = useState(false);
  const [hasMoreConversations, setHasMoreConversations] = useState<boolean>(initialHasMoreConversations);
  const [nextConversationsCursor, setNextConversationsCursor] = useState<ConversationCursor | null>(
    initialNextConversationsCursor
  );
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' | 'info' } | null>(null);

  // ── Chat states ──────────────────────────────────────────────────
  const [activeContactId, setActiveContactId] = useState<string | null>(initialContactId);
  const [searchQuery, setSearchQuery] = useState('');
  const [newMessage, setNewMessage] = useState('');
  const [windowError, setWindowError] = useState(false);
  const [stagedFile, setStagedFile] = useState<File | null>(null);
  const [showChatOnMobile, setShowChatOnMobile] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [selectedMessageIds, setSelectedMessageIds] = useState<Set<string>>(new Set());

  // Derived messages strictly scoped to the currently active conversation
  const messages = useMemo(
    () => (messagesState.contactId === activeContactId ? messagesState.items : []),
    [messagesState, activeContactId]
  );
  const messagesContactId = messagesState.contactId;

  // ── Refs ─────────────────────────────────────────────────────────
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const chatContainerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fetchSeqRef = useRef<number>(0);
  const activeFetchAbortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const pollMessagesAbortRef = useRef<AbortController | null>(null);
  const initialSelectionMade = useRef(initialConversations.length > 0);
  const initialMessagesLoadedRef = useRef<boolean>(
    (initialMessages.length > 0 || hasStreamedInitialMessages) && initialContactId !== null
  );
  const activeContactIdRef = useRef<string | null>(activeContactId);
  const conversationsRef = useRef<any[]>(conversations);
  const showChatOnMobileRef = useRef<boolean>(showChatOnMobile);
  const loadingMessagesRef = useRef<boolean>(loadingMessages);
  const inFlightReadsRef = useRef<Set<string>>(new Set());
  const confirmedReadAtRef = useRef<Map<string, number>>(new Map());
  const pendingAssignmentsRef = useRef<Map<string, {
    assignment: any;
    sequence: number;
    previousAssignment: any;
  }>>(new Map());
  const assignmentSeqRef = useRef<number>(0);

  // Keep synchronous refs updated
  useEffect(() => {
    activeContactIdRef.current = activeContactId;
  }, [activeContactId]);

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  useEffect(() => {
    showChatOnMobileRef.current = showChatOnMobile;
  }, [showChatOnMobile]);

  useEffect(() => {
    loadingMessagesRef.current = loadingMessages;
  }, [loadingMessages]);

  // Abort any in-flight message/pagination/poll requests on unmount
  useEffect(() => {
    return () => {
      activeFetchAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
      pollMessagesAbortRef.current?.abort();
    };
  }, []);

  // Centralized conversation transition: synchronously invalidates & aborts all prior in-flight requests
  const transitionToConversation = useCallback((nextContactId: string | null) => {
    activeFetchAbortRef.current?.abort();
    activeFetchAbortRef.current = null;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    pollMessagesAbortRef.current?.abort();
    pollMessagesAbortRef.current = null;

    fetchSeqRef.current += 1;
    activeContactIdRef.current = nextContactId;
    prevContactIdRef.current = null;
    messagesRef.current = [];
    hasMoreRef.current = true;
    loadingMoreRef.current = false;
    loadingMessagesRef.current = Boolean(nextContactId);

    setActiveContactId(nextContactId);
    setMessagesState({ contactId: nextContactId, items: [] });
    setHasMore(true);
    setLoadingMore(false);
    setLoadingMessages(Boolean(nextContactId));
    setSelectedMessageIds(new Set());
  }, []);

  // Sync active conversation with current filter transition
  useEffect(() => {
    if (!activeContactId) return;

    let filtered = conversations;
    const currentUserId = tenant?.user_id;

    if (activeFilter === 'mine' && currentUserId) {
      filtered = conversations.filter(c => c.assignment?.assigned_user_id === currentUserId);
    } else if (activeFilter === 'unassigned') {
      filtered = conversations.filter(c => !c.assignment?.assigned_user_id && !c.assignment?.team_id);
    } else if (activeFilter === 'team' && activeTeamId) {
      filtered = conversations.filter(c => c.assignment?.team_id === activeTeamId);
    }

    const stillVisible = filtered.some(c => c.contact?.id === activeContactId);
    if (!stillVisible) {
      transitionToConversation(null);
      setShowChatOnMobile(false);
    }
  }, [activeFilter, activeTeamId, conversations, tenant?.user_id, activeContactId, transitionToConversation]);

  // Gracefully reset team filter if activeTeamId is no longer in authorized teams list
  useEffect(() => {
    if (activeFilter === 'team' && activeTeamId) {
      if (teams && teams.length > 0 && !teams.some(t => t.id === activeTeamId)) {
        setActiveFilter('all');
        setActiveTeamId(null);
      }
    }
  }, [teams, activeFilter, activeTeamId]);

  // ── Message & Pagination State Refs (prevents dependency recreation loops) ──
  const messagesRef = useRef<ConversationMessage[]>(messages);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  const hasMoreRef = useRef(hasMore);
  useEffect(() => {
    hasMoreRef.current = hasMore;
  }, [hasMore]);

  const loadingMoreRef = useRef(loadingMore);
  useEffect(() => {
    loadingMoreRef.current = loadingMore;
  }, [loadingMore]);

  const prevContactIdRef = useRef<string | null>(null);

  // ── Scroll to bottom helper ──────────────────────────────────────
  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    messagesEndRef.current?.scrollIntoView({ behavior });
  }, []);

  // Helper: is the chat thread actually visible to the user (not background tab or closed mobile drawer)?
  const isThreadCurrentlyVisible = useCallback(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false;
    if (document.visibilityState !== 'visible') return false;
    const isDesktop = window.innerWidth >= 768;
    return isDesktop || showChatOnMobileRef.current;
  }, []);

  // ── Mark as read helper (waits for backend confirmation, deduplicated, visibility-aware) ──
  const markAsRead = useCallback(async (contactId: string, options?: { force?: boolean }) => {
    if (!contactId) return;
    if (!isThreadCurrentlyVisible()) return;
    if (inFlightReadsRef.current.has(contactId)) return;

    const targetConv = conversationsRef.current.find(c => c.contact?.id === contactId);
    const hasUnread = (targetConv?.unreadCount || 0) > 0;
    if (!options?.force && !hasUnread) {
      return;
    }

    inFlightReadsRef.current.add(contactId);
    try {
      const res = await fetch(`/api/chat/${encodeURIComponent(contactId)}/read`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'x-tenant-id': tenant?.id || '' },
      });

      if (!res.ok) {
        console.error('[markAsRead] Backend mark-as-read failed with status:', res.status);
        return;
      }

      const data = await res.json().catch(() => ({}));
      const confirmedAt = Date.now();
      confirmedReadAtRef.current.set(contactId, confirmedAt);
      if (data?.contactId && data.contactId !== contactId) {
        confirmedReadAtRef.current.set(data.contactId, confirmedAt);
      }

      // Clear unread count ONLY after backend confirms the DB update succeeded
      setConversations(prev =>
        prev.map(c =>
          c.contact.id === contactId || (data?.contactId && c.contact.id === data.contactId)
            ? { ...c, unreadCount: 0 }
            : c
        )
      );

      // Update global Sidebar / PWA badge without blind decrement before DB confirmation
      const phoneKey =
        data?.phoneKey ||
        normalizePhoneDigits(targetConv?.contact?.phone_number) ||
        null;
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('pingstack:conversation-read', {
            detail: { contactId: data?.contactId || contactId, phoneKey },
          })
        );
      }
    } catch (e) {
      console.error('Failed to mark as read:', e);
    } finally {
      inFlightReadsRef.current.delete(contactId);
    }
  }, [tenant?.id, isThreadCurrentlyVisible]);

  // ── Fetch messages helper (AbortController + request sequence + conversation ownership) ──
  const fetchMessages = useCallback(async (contactId: string, isLoadMore = false) => {
    if (!contactId) return;
    if (isLoadMore && (!hasMoreRef.current || loadingMoreRef.current)) return;

    // For initial conversation loads, abort any previous in-flight fetch/pagination/poll
    if (!isLoadMore) {
      activeFetchAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
      pollMessagesAbortRef.current?.abort();
    } else {
      loadMoreAbortRef.current?.abort();
    }

    const controller = new AbortController();
    if (isLoadMore) {
      loadMoreAbortRef.current = controller;
      loadingMoreRef.current = true;
      setLoadingMore(true);
    } else {
      activeFetchAbortRef.current = controller;
      loadingMessagesRef.current = true;
      setLoadingMessages(true);
    }

    // For initial fetch, bump sequence; for pagination, capture current conversation sequence
    const reqSeq = isLoadMore ? fetchSeqRef.current : ++fetchSeqRef.current;
    const container = chatContainerRef.current;
    const previousScrollHeight = container ? container.scrollHeight : 0;
    const previousScrollTop = container ? container.scrollTop : 0;

    try {
      const currentMsgs = messagesRef.current;
      const before = isLoadMore && currentMsgs.length > 0 ? currentMsgs[0].created_at : '';
      const limit = isLoadMore ? 30 : 20;
      const url = `/api/chat/${encodeURIComponent(contactId)}?limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ''}`;
      const res = await fetch(url, { credentials: 'include', signal: controller.signal });

      // Stale request check: discard if user switched conversations during in-flight fetch
      if (!isResponseCurrent(reqSeq, fetchSeqRef.current, contactId, activeContactIdRef.current)) {
        return;
      }

      if (res.ok) {
        const data: ConversationMessage[] = await res.json();
        if (!isResponseCurrent(reqSeq, fetchSeqRef.current, contactId, activeContactIdRef.current)) {
          return;
        }

        if (data.length < limit) {
          hasMoreRef.current = false;
          setHasMore(false);
        }
        if (isLoadMore) {
          setMessagesState(prev => mergePaginatedMessages(prev, contactId, data));
          setTimeout(() => {
            if (container && activeContactIdRef.current === contactId) {
              container.scrollTop = previousScrollTop + (container.scrollHeight - previousScrollHeight);
            }
          }, 0);
        } else {
          setMessagesState({ contactId, items: data });
          setTimeout(() => {
            if (activeContactIdRef.current === contactId) {
              scrollToBottom('auto');
            }
          }, 50);
        }
      } else if (res.status === 403 || res.status === 404) {
        if (contactId === activeContactIdRef.current) {
          transitionToConversation(null);
          setShowChatOnMobile(false);
        }
      }
    } catch (e: unknown) {
      if (e instanceof Error && e.name === 'AbortError') {
        return;
      }
      console.error(e);
    } finally {
      if (isLoadMore) {
        if (loadMoreAbortRef.current === controller) {
          loadMoreAbortRef.current = null;
          loadingMoreRef.current = false;
          setLoadingMore(false);
        }
      } else if (activeFetchAbortRef.current === controller) {
        activeFetchAbortRef.current = null;
        if (reqSeq === fetchSeqRef.current) {
          loadingMessagesRef.current = false;
          setLoadingMessages(false);
        }
      }
    }
  }, [scrollToBottom, transitionToConversation]);

  const loadingMoreConversationsRef = useRef<boolean>(false);
  const nextConversationsCursorRef = useRef<ConversationCursor | null>(initialNextConversationsCursor);

  useEffect(() => {
    nextConversationsCursorRef.current = nextConversationsCursor;
  }, [nextConversationsCursor]);

  // Commit streamed initial SSR messages ONLY if user has not already switched to another conversation
  const handleInitialMessagesStreamed = useCallback(
    (contactId: string, streamedMessages: ConversationMessage[]) => {
      if (!contactId) return;
      if (activeContactIdRef.current !== contactId || fetchSeqRef.current !== 0) {
        return;
      }
      const items = Array.isArray(streamedMessages) ? streamedMessages : [];
      setMessagesState({ contactId, items });
      if (items.length < 20) {
        hasMoreRef.current = false;
        setHasMore(false);
      }
      loadingMessagesRef.current = false;
      setLoadingMessages(false);
      void markAsRead(contactId);
      setTimeout(() => {
        if (activeContactIdRef.current === contactId) {
          scrollToBottom('auto');
        }
      }, 50);
    },
    [markAsRead, scrollToBottom]
  );

  // ── Load next page of older conversations using composite cursor (createdAt, id) ──
  const handleLoadMoreConversations = useCallback(async () => {
    const cursor = nextConversationsCursorRef.current;
    if (!cursor || loadingMoreConversationsRef.current) return;

    loadingMoreConversationsRef.current = true;
    setLoadingMoreConversations(true);
    try {
      const params = new URLSearchParams({
        paginated: '1',
        limit: String(CONVERSATIONS_PAGE_SIZE),
        cursorCreatedAt: cursor.createdAt,
        cursorId: cursor.id,
      });
      const res = await fetch(`/api/chat/conversations?${params.toString()}`, {
        credentials: 'include',
      });
      if (res.ok) {
        const payload = await res.json();
        const nextPage: ConversationLike[] = Array.isArray(payload) ? payload : (payload?.conversations || []);
        setConversations((prev) => appendPaginatedConversations(prev, nextPage));
        const nextHasMore = !Array.isArray(payload) ? Boolean(payload?.hasMore) : false;
        const nextCursor: ConversationCursor | null = !Array.isArray(payload) ? (payload?.nextCursor || null) : null;
        setHasMoreConversations(nextHasMore);
        setNextConversationsCursor(nextCursor);
      }
    } catch (e) {
      console.error('Failed to load older conversations:', e);
    } finally {
      loadingMoreConversationsRef.current = false;
      setLoadingMoreConversations(false);
    }
  }, []);

  // ── Fallback polling data fetchers (strictly guarded against stale conversation overwrites) ──
  const fetchStatusAndData = useCallback(async () => {
    const pollStartedAt = Date.now();
    try {
      const convsRes = await fetch(
        `/api/chat/conversations?paginated=1&limit=${CONVERSATIONS_PAGE_SIZE}`,
        { credentials: 'include' }
      );
      if (convsRes.ok) {
        const payload = await convsRes.json();
        const rawPage1: ConversationLike[] = Array.isArray(payload) ? payload : (payload?.conversations || []);

        // Reconcile optimistic assignments AND recently confirmed read state so stale polls
        // started before markAsRead completed never resurrect cleared unread badges
        const reconciledPage1 = rawPage1.map((conv) => {
          const pending = pendingAssignmentsRef.current.get(conv.contact.id);
          const reconciledUnread = resolvePolledUnreadCount(
            conv.contact.id,
            conv.unreadCount || 0,
            pollStartedAt,
            confirmedReadAtRef.current,
            inFlightReadsRef.current
          );
          return {
            ...conv,
            unreadCount: reconciledUnread,
            assignment: pending ? pending.assignment : conv.assignment,
          };
        });

        let nextMergedList: ConversationLike[] = reconciledPage1;
        setConversations((prev) => {
          const merged = mergePolledConversations(prev, reconciledPage1, CONVERSATIONS_PAGE_SIZE);
          nextMergedList = merged;
          return merged;
        });

        // Update Page 1 pagination cursor only if user has not already loaded older pages
        if (!Array.isArray(payload) && conversationsRef.current.length <= CONVERSATIONS_PAGE_SIZE) {
          setHasMoreConversations(Boolean(payload?.hasMore));
          setNextConversationsCursor(payload?.nextCursor || null);
        }

        const currentActive = activeContactIdRef.current;
        if (!currentActive && nextMergedList.length > 0 && !initialSelectionMade.current) {
          initialSelectionMade.current = true;
          transitionToConversation(nextMergedList[0].contact.id);
        } else if (
          currentActive &&
          reconciledPage1.length < CONVERSATIONS_PAGE_SIZE &&
          !nextMergedList.some((c) => c.contact?.id === currentActive)
        ) {
          // If active conversation is no longer present in authorized conversations list, clear selection
          transitionToConversation(null);
          setShowChatOnMobile(false);
        }
      }

      // Re-fetch active contact's latest messages ONLY if no initial load or pagination is active,
      // and guard strictly with AbortController + seq + contactId so it can NEVER flash stale messages
      const polledContactId = activeContactIdRef.current;
      const polledSeq = fetchSeqRef.current;
      if (polledContactId && !loadingMessagesRef.current && !loadingMoreRef.current) {
        pollMessagesAbortRef.current?.abort();
        const controller = new AbortController();
        pollMessagesAbortRef.current = controller;

        try {
          const msgRes = await fetch(`/api/chat/${encodeURIComponent(polledContactId)}?limit=20`, {
            credentials: 'include',
            signal: controller.signal,
          });
          if (!isResponseCurrent(polledSeq, fetchSeqRef.current, polledContactId, activeContactIdRef.current)) {
            return;
          }
          if (msgRes.ok) {
            const freshMsgs: ConversationMessage[] = await msgRes.json();
            if (!isResponseCurrent(polledSeq, fetchSeqRef.current, polledContactId, activeContactIdRef.current)) {
              return;
            }
            setMessagesState(prev => mergePolledMessages(prev, polledContactId, freshMsgs));
          } else if (msgRes.status === 403 || msgRes.status === 404) {
            if (polledContactId === activeContactIdRef.current) {
              transitionToConversation(null);
              setShowChatOnMobile(false);
            }
          }
        } catch (pollErr: unknown) {
          if (!(pollErr instanceof Error && pollErr.name === 'AbortError')) {
            console.error('Inbox message polling error:', pollErr);
          }
        } finally {
          if (pollMessagesAbortRef.current === controller) {
            pollMessagesAbortRef.current = null;
          }
        }
      }
    } catch (e) {
      console.error('Inbox polling error:', e);
    }
  }, [transitionToConversation]);

  const fetchTemplates = useCallback(async () => {
    try {
      const res = await fetch('/api/templates', { credentials: 'include' });
      if (res.ok) setTemplates((await res.json()) || []);
    } catch (e) {
      console.error('Failed to fetch templates:', e);
    }
  }, []);

  const fetchContacts = useCallback(async () => {
    try {
      const res = await fetch('/api/contacts', { credentials: 'include' });
      if (res.ok) setAllContacts((await res.json()) || []);
    } catch (e) {
      console.error('Failed to fetch contacts:', e);
    }
  }, []);

  // Consolidated team + member fetch (Pro plan only — avoids redundant /api/teams call & 403s on Starter/Growth)
  const fetchTeamsAndMembers = useCallback(async () => {
    try {
      const res = await fetch('/api/team-members', { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        setTeams(data.teams || []);
        setMembers(data.members || []);
      }
    } catch (e) {
      console.error('Failed to fetch team members:', e);
    }
  }, []);

  // Background non-blocking fetch of teams & members only when canonical teams entitlement is active
  const hasTeamsFeature =
    typeof teamsEnabled === 'boolean'
      ? teamsEnabled
      : isFeatureAllowedForPlan(tenant?.plan_type, 'teams');
  useEffect(() => {
    if (!hasTeamsFeature) return;
    const missingTeams = !initialTeams || initialTeams.length === 0;
    const missingMembers = !initialMembers || initialMembers.length === 0;
    if (missingTeams || missingMembers) {
      fetchTeamsAndMembers();
    }
  }, [hasTeamsFeature, fetchTeamsAndMembers, initialTeams, initialMembers]);

  // Lazy fetch templates when template drawer is toggled
  useEffect(() => {
    if (showTemplates && templates.length === 0) {
      fetchTemplates();
    }
  }, [showTemplates, templates.length, fetchTemplates]);

  // Lazy fetch contacts when user searches contacts or opens new chat
  useEffect(() => {
    if (searchQuery.trim().length > 0 && allContacts.length === 0) {
      fetchContacts();
    }
  }, [searchQuery, allContacts.length, fetchContacts]);

  const fetchStatusAndDataRef = useRef(fetchStatusAndData);
  useEffect(() => {
    fetchStatusAndDataRef.current = fetchStatusAndData;
  }, [fetchStatusAndData]);

  // ── Visibility & Polling (No immediate 0s duplicate fetch on mount) ─
  useEffect(() => {
    let intervalId: NodeJS.Timeout | null = null;

    const startPolling = () => {
      if (!intervalId) {
        intervalId = setInterval(() => {
          if (document.visibilityState === 'visible') {
            fetchStatusAndDataRef.current();
          }
        }, 3000);
      }
    };

    const stopPolling = () => {
      if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        fetchStatusAndDataRef.current();
        if (activeContactIdRef.current) {
          void markAsRead(activeContactIdRef.current);
        }
        startPolling();
      } else {
        stopPolling();
      }
    };

    startPolling();

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      stopPolling();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [markAsRead]);

  // ── Realtime subscription (Deduplicated token) ────────────────────
  useEffect(() => {
    if (!tenant?.id) return;
    let isMounted = true;

    const handleRealtimeMessage = (payload: any, eventType: 'INSERT' | 'UPDATE') => {
      const message = payload.new || payload.record || payload;
      if (!message || !message.id) return;

      const currentActiveId = activeContactIdRef.current;
      const activeConv = currentActiveId
        ? conversationsRef.current.find(c => c.contact?.id === currentActiveId)
        : null;
      const activePhone = activeConv?.contact?.phone_number || null;

      const isCurrentConversation = messageMatchesConversation(message, currentActiveId, activePhone);

      if (isCurrentConversation && currentActiveId) {
        setMessagesState(prev => {
          // Never write into a different conversation's message state
          if (prev.contactId !== currentActiveId) {
            return prev;
          }
          const existingIndex = prev.items.findIndex((m) => m.id === message.id);
          if (existingIndex >= 0) {
            const nextItems = [...prev.items];
            nextItems[existingIndex] = { ...nextItems[existingIndex], ...message };
            return { contactId: currentActiveId, items: nextItems };
          }
          setTimeout(() => {
            if (activeContactIdRef.current === currentActiveId) {
              scrollToBottom();
            }
          }, 50);
          return {
            contactId: currentActiveId,
            items: [...prev.items, message].sort(
              (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
            ),
          };
        });
      }

      const cleanMsgPhone = normalizePhoneDigits(message.phone_number);
      const isActivelyViewing = isCurrentConversation && isThreadCurrentlyVisible();

      if (eventType === 'INSERT' && message.direction === 'inbound' && message.status === 'received' && isActivelyViewing && currentActiveId) {
        // User is actively viewing this conversation — mark the newly arrived inbound message read on backend
        void markAsRead(currentActiveId, { force: true });
      }

      if (eventType === 'UPDATE' && message.direction === 'inbound' && message.status === 'read') {
        // Sync read state across tabs/devices: clear/reconcile conversation unread count from server
        fetchStatusAndDataRef.current();
      }

      setConversations(prev => {
        const idx = prev.findIndex(c =>
          (message.contact_id && c.contact.id === message.contact_id) ||
          (cleanMsgPhone && c.contact.phone_number && normalizePhoneDigits(c.contact.phone_number) === cleanMsgPhone) ||
          (cleanMsgPhone && c.contact.id === cleanMsgPhone)
        );
        if (idx === -1) {
          fetchStatusAndDataRef.current();
          return prev;
        }

        const existingConv = prev[idx];
        const newCreatedAt = new Date(message.created_at).getTime();
        const latestMessage =
          !existingConv.latestMessage || newCreatedAt >= new Date(existingConv.latestMessage.created_at).getTime()
            ? message
            : existingConv.latestMessage;

        let unreadCount = existingConv.unreadCount || 0;
        if (eventType === 'INSERT' && message.direction === 'inbound' && message.status === 'received') {
          unreadCount = isActivelyViewing ? 0 : Math.max(unreadCount + 1, 1);
        }

        const next = [...prev];
        next[idx] = {
          ...existingConv,
          latestMessage,
          unreadCount,
        };
        return next.sort(compareConversationsDesc);
      });
    };

    const realtimeChannelRef: { current: ReturnType<typeof dbPublic.channel> | null } = { current: null };

    const subscribeToMessages = async () => {
      try {
        const token = await getRealtimeToken(tenant.id);
        if (!token || !isMounted) return;

        dbPublic.realtime.setAuth(token);
        const channel = dbPublic.channel(`tenant:${tenant.id}`, { config: { private: true } })
          .on('broadcast', { event: 'INSERT' }, (p: any) => handleRealtimeMessage(p.payload || p, 'INSERT'))
          .on('broadcast', { event: 'UPDATE' }, (p: any) => handleRealtimeMessage(p.payload || p, 'UPDATE'))
          .subscribe();
        realtimeChannelRef.current = channel;
      } catch (err) {
        console.error('[realtime] subscribe failed', err);
      }
    };

    subscribeToMessages();
    return () => {
      isMounted = false;
      if (realtimeChannelRef.current) dbPublic.removeChannel(realtimeChannelRef.current);
    };
  }, [tenant?.id, scrollToBottom, markAsRead, isThreadCurrentlyVisible]);

  // ── Load messages when active contact changes (Skips duplicate on SSR fast-path) ──
  useEffect(() => {
    if (!activeContactId) {
      prevContactIdRef.current = null;
      return;
    }

    if (initialMessagesLoadedRef.current) {
      initialMessagesLoadedRef.current = false;
      prevContactIdRef.current = activeContactId;
      void markAsRead(activeContactId);
      // Ensure initial SSR messages are positioned at the bottom (latest message) on mount
      setTimeout(() => scrollToBottom('auto'), 50);
      return;
    }

    if (prevContactIdRef.current !== activeContactId) {
      prevContactIdRef.current = activeContactId;
      fetchMessages(activeContactId);
      void markAsRead(activeContactId);
    }
  }, [activeContactId, fetchMessages, markAsRead, scrollToBottom]);

  // Mark active conversation read when mobile chat drawer opens
  useEffect(() => {
    if (showChatOnMobile && activeContactId) {
      void markAsRead(activeContactId);
    }
  }, [showChatOnMobile, activeContactId, markAsRead]);

  // ── Window-closed check ───────────────────────────────────────────
  useEffect(() => {
    if (activeContactId && conversations.length > 0) {
      const conversation = conversations.find(c => c.contact.id === activeContactId);
      if (conversation) {
        const lastReceived = conversation.contact.last_received_at;
        const isClosed = !lastReceived || (Date.now() - new Date(lastReceived).getTime() > 24 * 60 * 60 * 1000);
        setWindowError(isClosed);
        if (isClosed) {
          setNewMessage(prev => prev === '' ? 'Chat window closed' : prev);
        } else {
          setNewMessage(prev => prev === 'Chat window closed' ? '' : prev);
        }
      }
    }
  }, [activeContactId, conversations]);

  // ── Event Handlers ────────────────────────────────────────────────
  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    if (
      activeContactId &&
      e.currentTarget.scrollTop === 0 &&
      hasMoreRef.current &&
      !loadingMoreRef.current &&
      !loadingMessagesRef.current &&
      messagesRef.current.length > 0
    ) {
      fetchMessages(activeContactId, true);
    }
  }, [activeContactId, fetchMessages]);

  const handleSelectContact = useCallback((contactId: string) => {
    if (contactId !== activeContactIdRef.current) {
      transitionToConversation(contactId);
    } else if (showChatOnMobileRef.current) {
      void markAsRead(contactId);
    }
    showChatOnMobileRef.current = true;
    setShowChatOnMobile(true);
  }, [transitionToConversation, markAsRead]);

  const handleSendMessage = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    const hasContent = newMessage.trim().length > 0;
    if ((!hasContent && !stagedFile) || sending || uploading || !activeContactId) return;

    const messageContent = newMessage;
    setNewMessage('');
    setSending(true);

    try {
      if (stagedFile) {
        setUploading(true);
        const formData = new FormData();
        formData.append('file', stagedFile);
        formData.append('mediaType', stagedFile.type.startsWith('image/') ? 'image' :
                                     stagedFile.type.startsWith('video/') ? 'video' :
                                     stagedFile.type.startsWith('audio/') ? 'audio' : 'document');
        formData.append('fileName', stagedFile.name);
        if (hasContent) formData.append('caption', messageContent);

        const res = await fetch(`/api/chat/${activeContactId}/attachment`, {
          method: 'POST',
          headers: { 'x-tenant-id': tenant?.id || '' },
          body: formData,
        });

        if (res.ok) {
          setStagedFile(null);
          setToast({ message: 'Attachment sent!', type: 'success' });
          fetchMessages(activeContactId);
        } else {
          const errorData = await res.json();
          if (errorData.code === 'WINDOW_CLOSED' || errorData.code === 'WINDOW_NEVER_OPENED') {
            setWindowError(true);
            setNewMessage('Chat window closed');
          } else {
            setToast({ message: errorData.error || 'Failed to send attachment', type: 'error' });
            setNewMessage(messageContent);
          }
        }
      } else {
        const res = await fetch(`/api/chat/${activeContactId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenant?.id || '' },
          body: JSON.stringify({ content: messageContent }),
        });
        if (res.ok) {
          fetchMessages(activeContactId);
        } else {
          const data = await res.json();
          if (data.code === 'WINDOW_CLOSED' || data.code === 'WINDOW_NEVER_OPENED') {
            setWindowError(true);
            setNewMessage('Chat window closed');
          } else {
            setToast({ message: data.error || 'Failed to send message', type: 'error' });
            setNewMessage(messageContent);
          }
        }
      }
    } catch (err: any) {
      setToast({ message: err.message || 'Send failed', type: 'error' });
      setNewMessage(messageContent);
    } finally {
      setSending(false);
      setUploading(false);
    }
  }, [activeContactId, fetchMessages, newMessage, sending, stagedFile, tenant?.id, uploading]);

  const handleSendTemplate = useCallback(async (template: any, vars: Record<string, string>) => {
    if (!activeContactId) return;
    setSending(true);
    setShowTemplates(false);
    try {
      const res = await fetch(`/api/chat/${activeContactId}/template`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenant?.id || '' },
        body: JSON.stringify({
          templateName: template.name,
          language: template.language || 'en_US',
          variables: Object.values(vars),
        }),
      });
      if (res.ok) {
        setToast({ message: 'Template sent successfully', type: 'success' });
        setWindowError(false);
        fetchMessages(activeContactId);
      } else {
        const data = await res.json();
        setToast({ message: data.error || 'Failed to send template', type: 'error' });
      }
    } catch (err) {
      setToast({ message: 'Error sending template', type: 'error' });
    } finally {
      setSending(false);
    }
  }, [activeContactId, fetchMessages, tenant?.id]);

  const handleBulkDelete = useCallback(async () => {
    if (selectedMessageIds.size === 0) return;
    const count = selectedMessageIds.size;
    const confirmMessage = count === 1
      ? 'Are you sure you want to delete this message?'
      : `Are you sure you want to delete these ${count} messages?`;
    if (!confirm(confirmMessage)) return;
    try {
      const res = await fetch('/api/messages/bulk-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenant?.id || '' },
        body: JSON.stringify({ ids: Array.from(selectedMessageIds) }),
      });
      if (res.ok) {
        setMessagesState(prev => ({
          contactId: prev.contactId,
          items: prev.items.filter(m => !selectedMessageIds.has(m.id)),
        }));
        setSelectedMessageIds(new Set());
        setToast({ message: count === 1 ? 'Message deleted' : `${count} messages deleted`, type: 'success' });
      } else {
        setToast({ message: 'Failed to delete messages', type: 'error' });
      }
    } catch {
      setToast({ message: 'Error deleting messages', type: 'error' });
    }
  }, [selectedMessageIds, tenant?.id]);

  const handleDeleteMessage = useCallback(async (messageId: string) => {
    if (!confirm('Are you sure you want to delete this message?')) return;
    try {
      const res = await fetch(`/api/messages/${messageId}`, {
        method: 'DELETE',
        headers: { 'x-tenant-id': tenant?.id || '' },
      });
      if (res.ok) {
        setMessagesState(prev => ({
          contactId: prev.contactId,
          items: prev.items.filter(m => m.id !== messageId),
        }));
        setToast({ message: 'Message deleted', type: 'success' });
      } else {
        setToast({ message: 'Failed to delete message', type: 'error' });
      }
    } catch {
      setToast({ message: 'Error deleting message', type: 'error' });
    }
  }, [tenant?.id]);

  const handleDeleteConversation = useCallback(async (contactId: string) => {
    try {
      const res = await fetch(`/api/chat/${encodeURIComponent(contactId)}`, {
        method: 'DELETE',
        headers: { 'x-tenant-id': tenant?.id || '' },
      });
      if (res.ok) {
        setConversations(prev => {
          const updated = prev.filter(c => c.contact.id !== contactId);
          if (activeContactIdRef.current === contactId) {
            const nextActiveId = updated.length > 0 ? updated[0].contact.id : null;
            transitionToConversation(nextActiveId);
            setShowChatOnMobile(false);
          }
          return updated;
        });
        setToast({ message: 'Conversation deleted', type: 'success' });
      } else {
        const data = await res.json().catch(() => ({}));
        setToast({ message: data.error || 'Failed to delete conversation', type: 'error' });
      }
    } catch {
      setToast({ message: 'Error deleting conversation', type: 'error' });
    }
  }, [tenant?.id, transitionToConversation]);

  const handleToggleMessageSelect = useCallback((id: string) => {
    setSelectedMessageIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const handleFileSelect = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] || null;
    setStagedFile(file);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, []);

  const handleAssignConversation = useCallback(async (contactId: string, teamId: string | null, assignedUserId: string | null) => {
    // 1. Capture current assignment state as rollback anchor
    const currentConv = conversations.find(c => c.contact?.id === contactId);
    const previousAssignment = currentConv?.assignment || null;

    // 2. Resolve team and user objects from teams/members lists
    const targetTeam = teams.find(t => t.id === teamId) || null;
    const targetUser = members.find(m => m.id === assignedUserId) || null;

    const optimisticAssignment = {
      tenant_id: tenant?.id || '',
      contact_id: contactId,
      team_id: teamId,
      assigned_user_id: assignedUserId,
      status: 'open',
      team: targetTeam ? { id: targetTeam.id, name: targetTeam.name, color: targetTeam.color } : null,
      assigned_user: targetUser ? { id: targetUser.id, name: targetUser.name, email: targetUser.email } : null
    };

    // 3. Increment monotonic sequence and record pending assignment
    const seq = ++assignmentSeqRef.current;
    pendingAssignmentsRef.current.set(contactId, {
      assignment: optimisticAssignment,
      sequence: seq,
      previousAssignment
    });

    // 4. Immediately apply local-first optimistic state to conversations list
    setConversations(prev => prev.map(c => {
      if (c.contact?.id === contactId) {
        return { ...c, assignment: optimisticAssignment };
      }
      return c;
    }));

    try {
      const res = await fetch(`/api/chat/${contactId}/assign`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-tenant-id': tenant?.id || ''
        },
        body: JSON.stringify({ teamId, assignedUserId })
      });

      const data = await res.json().catch(() => ({}));

      // Check if this request is still the newest user selection for this contact
      const pending = pendingAssignmentsRef.current.get(contactId);
      if (pending && pending.sequence === seq) {
        if (!res.ok) {
          // Revert to confirmed previous assignment on failure
          pendingAssignmentsRef.current.delete(contactId);
          setConversations(prev => prev.map(c => {
            if (c.contact?.id === contactId) {
              return { ...c, assignment: pending.previousAssignment };
            }
            return c;
          }));
          setToast({ message: data.error || 'Failed to update conversation assignment', type: 'error' });
        } else {
          // Confirm authoritative server assignment
          const serverAssignment = data.assignment || optimisticAssignment;
          pendingAssignmentsRef.current.delete(contactId);
          setConversations(prev => prev.map(c => {
            if (c.contact?.id === contactId) {
              return { ...c, assignment: serverAssignment };
            }
            return c;
          }));
          setToast({ message: 'Conversation assignment updated', type: 'success' });
        }
      }
    } catch (e) {
      console.error('Assignment error:', e);
      const pending = pendingAssignmentsRef.current.get(contactId);
      if (pending && pending.sequence === seq) {
        pendingAssignmentsRef.current.delete(contactId);
        setConversations(prev => prev.map(c => {
          if (c.contact?.id === contactId) {
            return { ...c, assignment: pending.previousAssignment };
          }
          return c;
        }));
        setToast({ message: 'Network error updating assignment', type: 'error' });
      }
    }
  }, [conversations, teams, members, tenant?.id]);

  return {
    // states
    conversations,
    setConversations,
    allContacts,
    messages,
    messagesContactId,
    templates,
    teams,
    setTeams,
    members,
    setMembers,
    activeFilter,
    setActiveFilter,
    activeTeamId,
    setActiveTeamId,
    loading,
    loadingMessages,
    loadingMoreConversations,
    hasMoreConversations,
    sending,
    uploading,
    loadingMore,
    hasMore,
    toast,
    setToast,
    activeContactId,
    setActiveContactId,
    searchQuery,
    setSearchQuery,
    newMessage,
    setNewMessage,
    windowError,
    stagedFile,
    setStagedFile,
    showChatOnMobile,
    setShowChatOnMobile,
    showTemplates,
    setShowTemplates,
    selectedMessageIds,
    setSelectedMessageIds,

    // refs
    messagesEndRef,
    chatContainerRef,
    fileInputRef,

    // handlers
    handleScroll,
    handleInitialMessagesStreamed,
    handleLoadMoreConversations,
    handleSelectContact,
    handleSendMessage,
    handleSendTemplate,
    handleBulkDelete,
    handleDeleteMessage,
    handleDeleteConversation,
    handleToggleMessageSelect,
    handleFileSelect,
    handleFileChange,
    handleAssignConversation,
  };
}

