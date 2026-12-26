import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { getTenantServer } from '@/lib/server/tenant';
import { getCampaignsServer } from '@/lib/server/campaigns';
import { getTemplatesServer } from '@/lib/server/templates';
import { getGroupsServer } from '@/lib/server/groups';
import { getContactsServer } from '@/lib/server/contacts';
import { getUserWorkspaceAuthServer } from '@/lib/server/teams';
import CampaignsClient from './_components/CampaignsClient';

export default async function CampaignsPage() {
  const reqHeaders = await headers();
  const tenantId = reqHeaders.get('x-tenant-id');
  const userId = reqHeaders.get('x-user-id');

  if (!tenantId || !userId) {
    redirect('/login');
  }

  // Resolve workspace auth & tenant in parallel before fetching module data
  const [auth, tenant] = await Promise.all([
    getUserWorkspaceAuthServer(userId, tenantId),
    getTenantServer(),
  ]);

  if (!tenant) {
    redirect('/login');
  }

  // Enforce server-side workspace RBAC before querying or reading cached campaign data
  if (!auth.isAuthorized || !auth.permissions.campaigns_view) {
    redirect('/dashboard');
  }

  // Start CreateCampaignModal dependencies in parallel, but stream them so the campaign list renders first
  const wabaId = tenant.whatsapp_account?.business_id ?? '';
  const modalDepsPromise = Promise.all([
    getTemplatesServer(tenantId, true, wabaId).catch(() => []),
    getGroupsServer(tenantId).catch(() => []),
    getContactsServer(tenantId, 100).catch(() => []),
  ]).then(([templates, groups, rawContacts]) => ({
    templates: templates || [],
    groups: groups || [],
    contacts: Array.isArray(rawContacts) ? rawContacts : (rawContacts?.contacts || []),
  }));

  const campaigns = await getCampaignsServer(tenantId);

  return (
    <CampaignsClient
      tenant={tenant}
      planType={tenant.plan_type || 'starter'}
      initialCampaigns={campaigns || []}
      initialTemplates={[]}
      initialGroups={[]}
      initialContacts={[]}
      modalDepsPromise={modalDepsPromise}
    />
  );
}
