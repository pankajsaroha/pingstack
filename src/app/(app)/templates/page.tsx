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

  // Resolve workspace auth & tenant in parallel before fetching module data
  const [auth, tenant] = await Promise.all([
    userId ? getUserWorkspaceAuthServer(userId, tenantId) : Promise.resolve(null),
    getTenantServer(),
  ]);

  if (!tenant) {
    redirect('/login');
  }

  // Enforce server-side workspace RBAC before querying or rendering templates data
  if (auth && (!auth.isAuthorized || !auth.permissions.templates_view)) {
    redirect('/dashboard');
  }

  const wabaId = tenant.whatsapp_account?.business_id ?? '';
  const templates = await getTemplatesServer(tenantId, false, wabaId);

  return (
    <TemplatesClient
      tenant={tenant}
      initialTemplates={templates}
    />
  );
}
