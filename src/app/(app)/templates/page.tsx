import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { getTenantServer } from '@/lib/server/tenant';
import { getTemplatesServer } from '@/lib/server/templates';
import { getUserWorkspaceAuthServer } from '@/lib/server/teams';
import TemplatesClient from './_components/TemplatesClient';

export default async function TemplatesPage() {
  const reqHeaders = await headers();
  const tenantId = reqHeaders.get('x-tenant-id');
  const userId = reqHeaders.get('x-user-id');

  if (!tenantId) {
    redirect('/login');
  }

  // Enforce server-side workspace RBAC before querying or rendering templates data
  if (userId) {
    const auth = await getUserWorkspaceAuthServer(userId, tenantId);
    if (!auth.isAuthorized || !auth.permissions.templates_view) {
      redirect('/dashboard');
    }
  }

  const [tenant, templates] = await Promise.all([
    getTenantServer(),
    getTemplatesServer(tenantId)
  ]);

  if (!tenant) {
    redirect('/login');
  }

  return (
    <TemplatesClient
      tenant={tenant}
      initialTemplates={templates}
    />
  );
}
