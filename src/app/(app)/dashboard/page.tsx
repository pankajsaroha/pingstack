import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { getTenantServer } from '@/lib/server/tenant';
import { getStatsServer } from '@/lib/server/stats';
import DashboardClient from './_components/DashboardClient';

export default async function DashboardPage() {
  const reqHeaders = await headers();
  const tenantId = reqHeaders.get('x-tenant-id');

  if (!tenantId) {
    redirect('/login');
  }

  // Start secondary stats query in parallel with tenant resolution,
  // but do NOT block initial dashboard rendering on secondary statistics.
  const statsPromise = getStatsServer(tenantId).catch(() => null);
  const tenant = await getTenantServer();

  if (!tenant) {
    redirect('/login');
  }

  return (
    <DashboardClient
      initialTenant={tenant}
      statsPromise={statsPromise}
    />
  );
}
