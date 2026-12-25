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

  // Enforce server-side workspace RBAC before querying or rendering contacts data
  if (userId) {
    const auth = await getUserWorkspaceAuthServer(userId, tenantId);
    if (!auth.isAuthorized || !auth.permissions.contacts_view) {
      redirect('/dashboard');
    }
  }

  const [tenant, contactsResult, templates] = await Promise.all([
    getTenantServer(),
    getContactsServer(tenantId, 10),
    getTemplatesServer(tenantId)
  ]);

  if (!tenant) {
    redirect('/login');
  }

  return (
    <ContactsClient
      initialContacts={contactsResult}
      initialTemplates={templates}
    />
  );
}
