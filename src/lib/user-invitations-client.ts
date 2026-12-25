'use client';

import type { Team } from '@/types';

export interface UserPendingInvitation {
  id: string;
  token: string;
  tenant_id: string;
  workspace_name: string;
  email: string;
  role: 'admin' | 'member';
  teams: Team[];
  expires_at: string;
  created_at: string;
  inviter_name?: string;
}

export interface FetchInvitationsOptions {
  /** Authenticated user identity (user_id or email) used to isolate cache entries per user. */
  userKey?: string | null;
  /** Bypass fresh cache entry and fetch from server. */
  force?: boolean;
}

const CACHE_TTL_MS = 30_000;

let activeUserKey: string | null = null;
let cacheGeneration = 0;
let inFlightRequest: { userKey: string; generation: number; promise: Promise<UserPendingInvitation[]> } | null = null;
let cachedEntry: { userKey: string; invitations: UserPendingInvitation[]; fetchedAt: number } | null = null;

function normalizeUserKey(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Fetches pending invitations for the authenticated user, strictly isolated by userKey.
 * - Deduplicates concurrent in-flight requests for the same user.
 * - Reuses fresh entries (30s TTL) across WorkspaceSwitcher and PendingInvitationsCard.
 * - Never shares cache entries across different authenticated users or anonymous calls.
 * - Guards against late-resolving in-flight responses writing back after invalidation/logout.
 */
export async function fetchUserInvitationsClient(
  options: FetchInvitationsOptions | boolean = {}
): Promise<UserPendingInvitation[]> {
  const normalizedOptions: FetchInvitationsOptions =
    typeof options === 'boolean' ? { force: options } : options;
  const force = Boolean(normalizedOptions.force);
  const userKey = normalizeUserKey(normalizedOptions.userKey);

  // If authenticated user identity is unavailable, never read or populate shared cache
  if (!userKey) {
    clearUserInvitationsCache();
    const res = await fetch('/api/user/invitations', {
      credentials: 'include',
      cache: 'no-store',
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.invitations) ? data.invitations : [];
  }

  // User identity switched (e.g. SPA logout/login or account change): discard prior user's cache immediately
  if (activeUserKey !== userKey) {
    activeUserKey = userKey;
    cacheGeneration += 1;
    cachedEntry = null;
    inFlightRequest = null;
  }

  const now = Date.now();
  if (
    !force &&
    cachedEntry &&
    cachedEntry.userKey === userKey &&
    now - cachedEntry.fetchedAt < CACHE_TTL_MS
  ) {
    return cachedEntry.invitations;
  }

  if (!force && inFlightRequest && inFlightRequest.userKey === userKey) {
    return inFlightRequest.promise;
  }

  const requestGeneration = cacheGeneration;
  const promise = (async () => {
    const res = await fetch('/api/user/invitations', {
      credentials: 'include',
      cache: 'no-store',
    });
    if (!res.ok) {
      return [];
    }
    const data = await res.json();
    const invitations: UserPendingInvitation[] = Array.isArray(data?.invitations) ? data.invitations : [];

    // Only write back if neither user identity nor cache generation changed while request was in flight
    if (cacheGeneration === requestGeneration && activeUserKey === userKey) {
      cachedEntry = { userKey, invitations, fetchedAt: Date.now() };
    }
    return invitations;
  })().finally(() => {
    if (inFlightRequest && inFlightRequest.promise === promise) {
      inFlightRequest = null;
    }
  });

  inFlightRequest = { userKey, generation: requestGeneration, promise };
  return promise;
}

/**
 * Silently clears all cached/in-flight invitations state without triggering a refetch event.
 * Use on logout or authentication identity change so another user can never observe stale entries.
 */
export function clearUserInvitationsCache(): void {
  activeUserKey = null;
  cacheGeneration += 1;
  cachedEntry = null;
  inFlightRequest = null;
}

/**
 * Clears the cached invitations list and notifies listeners (WorkspaceSwitcher, PendingInvitationsCard)
 * after accept, decline, revoke, or workspace switch mutations.
 */
export function invalidateUserInvitationsCache(): void {
  cacheGeneration += 1;
  cachedEntry = null;
  inFlightRequest = null;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('pingstack:invitations-updated'));
  }
}
