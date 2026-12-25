'use client';

import { useEffect, useRef } from 'react';
import { useTenant } from '@/context/tenant-context';

export default function TimezoneSync() {
  const { tenant } = useTenant();
  const syncedTenantRef = useRef<string | null>(null);

  useEffect(() => {
    if (!tenant?.id) return;
    if (syncedTenantRef.current === tenant.id) return;

    const syncTimezone = async () => {
      try {
        const userTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (!userTimezone) return;

        syncedTenantRef.current = tenant.id;

        // Only PATCH if different or missing — avoids redundant GET /api/tenant/me
        if (tenant.timezone !== userTimezone) {
          await fetch('/api/tenant/me', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ timezone: userTimezone }),
          });
        }
      } catch (e) {
        console.error('[TimezoneSync] Failed to sync timezone:', e);
      }
    };

    syncTimezone();
  }, [tenant?.id, tenant?.timezone]);

  return null;
}
