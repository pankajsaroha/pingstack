import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { getTenantServer } from '@/lib/server/tenant';
import { getGroupsServer } from '@/lib/server/groups';
import { getUserWorkspaceAuthServer } from '@/lib/server/teams';
import GroupsClient from './_components/GroupsClient';

export default async function GroupsPage() {
  const reqHeaders = await headers();
  const tenantId = reqHeaders.get('x-tenant-id');
  const userId = reqHeaders.get('x-user-id');

  if (!tenantId) {
    redirect('/login');
  }

  // Enforce server-side workspace RBAC before querying or rendering groups data
  if (userId) {
    const auth = await getUserWorkspaceAuthServer(userId, tenantId);
    if (!auth.isAuthorized || !auth.permissions.contacts_view) {
      redirect('/dashboard');
    }
  }

  const [tenant, groups] = await Promise.all([
    getTenantServer(),
    getGroupsServer(tenantId)
  ]);

  if (!tenant) {
    redirect('/login');
  }

  return (
    <GroupsClient
      initialGroups={groups}
    />
  );
}
