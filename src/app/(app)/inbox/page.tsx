import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { getTenantServer } from '@/lib/server/tenant';
import { getConversationsPageServer, getInitialMessagesServer } from '@/lib/server/chat';
import { isFeatureAllowed } from '@/lib/limits';
import InboxClient from './_components/InboxClient';

export default async function InboxPage() {
  const reqHeaders = await headers();
  const tenantId = reqHeaders.get('x-tenant-id');
  const userId = reqHeaders.get('x-user-id');

  if (!tenantId || !userId) {
    redirect('/login');
  }

  // Fast-Path: Resolve authenticated tenant and first page of authorized conversations in parallel
  const [tenant, conversationsPage] = await Promise.all([
    getTenantServer(),
    getConversationsPageServer({ tenantId, userId, limit: 30 }),
  ]);

  if (!tenant) {
    redirect('/login');
  }

  if (conversationsPage.status === 'forbidden') {
    redirect('/dashboard');
  }

  const conversations = conversationsPage.conversations;

  // Evaluate canonical server-side teams entitlement without extra DB query
  const teamsEnabled = await isFeatureAllowed(tenantId, 'teams', tenant);

  // Stream initial messages for the top conversation so the conversation list renders immediately
  const firstContactId = conversations.length > 0 ? conversations[0].contact.id : null;
  const initialMessagesPromise = firstContactId
    ? getInitialMessagesServer(tenantId, firstContactId, 20).catch(() => [])
    : undefined;

  return (
    <InboxClient
      initialConversations={conversations}
      initialHasMoreConversations={conversationsPage.hasMore}
      initialNextConversationsCursor={conversationsPage.nextCursor}
      initialMessages={[]}
      initialMessagesContactId={firstContactId}
      initialMessagesPromise={initialMessagesPromise}
      initialContacts={[]}
      initialTemplates={[]}
      initialTeams={[]}
      initialMembers={[]}
      teamsEnabled={teamsEnabled}
      tenant={tenant}
    />
  );
}
