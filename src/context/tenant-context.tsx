'use client';

import { createContext, useContext, useState, useEffect, useCallback, useRef, ReactNode } from 'react';
import { dbPublic } from '@/lib/db';
import { updateAppBadge } from '@/lib/push-client';

import { getRealtimeToken } from '@/lib/realtime-token';
import { clearUserInvitationsCache } from '@/lib/user-invitations-client';
import type { Tenant } from '@/types';

export interface TenantContextValue {
  tenant: Tenant | null;
  setTenant: (tenant: Tenant | null) => void;
  refreshTenant: () => Promise<void>;
  unreadConversationsCount: number;
  refreshUnreadCount: () => Promise<void>;
}

const TenantContext = createContext<TenantContextValue | null>(null);

export function TenantProvider({
  initialTenant,
  children,
}: {
  initialTenant: Tenant | null;
  children: ReactNode;
}) {
  const [tenant, setTenant] = useState<Tenant | null>(initialTenant);
  const [unreadConversationsCount, setUnreadConversationsCount] = useState<number>(0);
  const unreadContactIdsRef = useRef<Set<string>>(new Set());
  const lastUnreadFetchRef = useRef<number>(0);
  const unreadFetchInFlightRef = useRef<boolean>(false);
  const prevUserIdentityRef = useRef<string | null>(initialTenant?.user_id || initialTenant?.user_email || null);

  // Clear per-user invitations client cache whenever authenticated user identity changes or clears
  useEffect(() => {
    const currentIdentity = tenant?.user_id || tenant?.user_email || null;
    if (prevUserIdentityRef.current !== currentIdentity) {
      clearUserInvitationsCache();
      prevUserIdentityRef.current = currentIdentity;
    }
  }, [tenant?.user_id, tenant?.user_email]);

  // Synchronize the Home Screen / PWA App Icon Badge with authoritative unread count
  useEffect(() => {
    updateAppBadge(unreadConversationsCount);
  }, [unreadConversationsCount]);

  const refreshTenant = useCallback(async () => {
    try {
      const res = await fetch('/api/tenant/me', { credentials: 'include' });
      if (res.ok) {
        setTenant(await res.json());
      }
    } catch (e: unknown) {
      if (!(e instanceof Error && e.name === 'AbortError')) {
        console.warn('[TenantContext] Tenant refresh temporarily unavailable');
      }
    }
  }, []);

  const refreshUnreadCount = useCallback(async (force = false) => {
    if (!tenant?.id) return;
    const now = Date.now();
    // Debounce/throttle simultaneous triggers (e.g. visibilitychange + focus firing together on tab return)
    if (!force && (unreadFetchInFlightRef.current || now - lastUnreadFetchRef.current < 1500)) {
      return;
    }
    unreadFetchInFlightRef.current = true;
    lastUnreadFetchRef.current = now;
    try {
      const headers: Record<string, string> = {
        'x-tenant-id': tenant.id,
      };
      if (tenant.user_id) {
        headers['x-user-id'] = tenant.user_id;
      }
      const res = await fetch('/api/chat/unread-count', {
        headers,
        credentials: 'include',
      });
      if (res.ok) {
        const data = await res.json();
        const contactIds = data.contactIds || [];
        unreadContactIdsRef.current = new Set(contactIds);
        setUnreadConversationsCount(contactIds.length);
      }
    } catch (e: unknown) {
      if (!(e instanceof Error && e.name === 'AbortError')) {
        console.warn('[TenantContext] Unread count refresh deferred (network reconnecting)');
      }
    } finally {
      unreadFetchInFlightRef.current = false;
    }
  }, [tenant?.id, tenant?.user_id]);

  // Initial load of unread count & periodic visibility re-sync
  useEffect(() => {
    refreshUnreadCount(true);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshUnreadCount(false);
      }
    };

    const handleFocusOrOnline = () => {
      refreshUnreadCount(false);
    };

    // Rehydrate unread count when window gains focus or comes back online
    window.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocusOrOnline);
    window.addEventListener('online', handleFocusOrOnline);

    return () => {
      window.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocusOrOnline);
      window.removeEventListener('online', handleFocusOrOnline);
    };
  }, [refreshUnreadCount]);

  // Listen to custom conversation-read events dispatched after backend mark-as-read succeeds
  useEffect(() => {
    const handleConversationRead = (e: Event) => {
      const customEvent = e as CustomEvent<{ contactId?: string; phoneKey?: string | null }>;
      const contactId = customEvent.detail?.contactId;
      const phoneKey = customEvent.detail?.phoneKey;
      let changed = false;
      if (contactId && unreadContactIdsRef.current.has(contactId)) {
        unreadContactIdsRef.current.delete(contactId);
        changed = true;
      }
      if (phoneKey && unreadContactIdsRef.current.has(phoneKey)) {
        unreadContactIdsRef.current.delete(phoneKey);
        changed = true;
      }
      if (changed) {
        setUnreadConversationsCount(unreadContactIdsRef.current.size);
      }
    };

    window.addEventListener('pingstack:conversation-read', handleConversationRead);
    return () => {
      window.removeEventListener('pingstack:conversation-read', handleConversationRead);
    };
  }, []);

  // Supabase Realtime synchronization for global unread counter across all workspace pages
  useEffect(() => {
    if (!tenant?.id) return;
    let isMounted = true;

    const realtimeChannelRef: { current: ReturnType<typeof dbPublic.channel> | null } = { current: null };

    const extractRealtimeRecord = (p: { payload?: Record<string, unknown> } & Record<string, unknown>) => {
      const outer = (p.payload || p) as Record<string, unknown>;
      return (outer.record || outer.new || outer) as {
        contact_id?: string | null;
        phone_number?: string | null;
        direction?: string;
        status?: string;
      };
    };

    const subscribeToRealtime = async () => {
      try {
        const token = await getRealtimeToken(tenant.id);
        if (!token || !isMounted) return;

        dbPublic.realtime.setAuth(token);
        const channel = dbPublic.channel(`tenant:${tenant.id}`, { config: { private: true } })
          .on('broadcast', { event: 'INSERT' }, (p: { payload?: Record<string, unknown> } & Record<string, unknown>) => {
            const message = extractRealtimeRecord(p);
            if (!message) return;
            if (message.direction === 'inbound' && message.status === 'received') {
              // For non-admins, re-fetch authoritative authorized unread count so unassigned/other-team chats never leak into badge
              const isWorkspaceAdmin = tenant.workspace_role === 'admin' || tenant.user_role === 'admin' || tenant.user_role === 'superadmin';
              if (!isWorkspaceAdmin) {
                refreshUnreadCount(true);
                return;
              }
              const cleanPhone = message.phone_number ? message.phone_number.replace(/\D/g, '') : null;
              const convKey = message.contact_id || cleanPhone;
              if (convKey && !unreadContactIdsRef.current.has(convKey)) {
                unreadContactIdsRef.current.add(convKey);
                setUnreadConversationsCount(unreadContactIdsRef.current.size);
              }
            }
          })
          .on('broadcast', { event: 'UPDATE' }, (p: { payload?: Record<string, unknown> } & Record<string, unknown>) => {
            const message = extractRealtimeRecord(p);
            if (message?.status === 'read') {
              // Re-fetch accurate count from DB to ensure perfect synchronization across tabs/devices
              refreshUnreadCount(true);
            }
          })
          .subscribe();

        realtimeChannelRef.current = channel;
      } catch (err) {
        console.error('[TenantContext] Realtime subscription error:', err);
      }
    };

    subscribeToRealtime();

    return () => {
      isMounted = false;
      if (realtimeChannelRef.current) {
        dbPublic.removeChannel(realtimeChannelRef.current);
      }
    };
  }, [tenant?.id, tenant?.workspace_role, tenant?.user_role, refreshUnreadCount]);

  return (
    <TenantContext.Provider value={{
      tenant,
      setTenant,
      refreshTenant,
      unreadConversationsCount,
      refreshUnreadCount,
    }}>
      {children}
    </TenantContext.Provider>
  );
}

export function useTenant(): TenantContextValue {
  const ctx = useContext(TenantContext);
  if (!ctx) {
    throw new Error('useTenant must be used inside <TenantProvider>');
  }
  return ctx;
}
