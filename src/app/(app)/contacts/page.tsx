import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { getTenantServer } from '@/lib/server/tenant';
import { getContactsServer } from '@/lib/server/contacts';
import { getTemplatesServer } from '@/lib/server/templates';
import { getUserWorkspaceAuthServer } from '@/lib/server/teams';
import ContactsClient from './_components/ContactsClient';

export default async function ContactsPage() {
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

  // Enforce server-side workspace RBAC before querying or rendering contacts data
  if (auth && (!auth.isAuthorized || !auth.permissions.contacts_view)) {
    redirect('/dashboard');
  }

  // Start Templates lookup for SendTemplateModal in parallel, but stream it so Contacts renders first
  const wabaId = tenant.whatsapp_account?.business_id ?? '';
  const templatesPromise = getTemplatesServer(tenantId, false, wabaId).catch(() => []);
  const contactsResult = await getContactsServer(tenantId, 10);

  return (
    <ContactsClient
      initialContacts={contactsResult}
      initialTemplates={[]}
      templatesPromise={templatesPromise}
    />
  );
}
