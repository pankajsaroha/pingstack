/**
 * Regression tests for P0 security/cache fixes & Phase 2 safe optimizations:
 * 1. Private Cache-Control on /api/templates, /api/groups, /api/groups/contacts, /api/campaigns
 * 2. SSR/API RBAC permission enforcement (Team Member vs Workspace Admin vs Platform Admin)
 * 3. Canonical campaigns cache & live status reconciliation (getCampaignsPageServer + GET /api/campaigns)
 * 4. Invitations client request deduplication & invalidation
 */
import assert from 'node:assert/strict';

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MEMBER_USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PLATFORM_ADMIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

async function main() {
  let activeRole: 'admin' | 'member' | 'platform_admin' = 'admin';
  let customPermissions: Record<string, boolean> | null = null;
  let invitationsFetchCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);

    if (url.includes('/api/user/invitations')) {
      invitationsFetchCount += 1;
      await new Promise((r) => setTimeout(r, 10));
      return new Response(
        JSON.stringify({
          invitations: [
            {
              id: 'inv-1',
              token: 'tok-1',
              tenant_id: TENANT_ID,
              workspace_name: 'Acme',
              email: 'user@acme.test',
              role: 'member',
              teams: [],
              expires_at: '2030-01-01T00:00:00Z',
              created_at: '2026-12-25T00:00:00Z',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/rest/v1/users')) {
      if (activeRole === 'platform_admin') {
        return new Response(
          JSON.stringify({
            id: PLATFORM_ADMIN_ID,
            email: 'super@pingstack.in',
            tenant_id: TENANT_ID,
            workspace_role: 'member',
            role: 'superadmin',
            permissions: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          id: activeRole === 'admin' ? ADMIN_USER_ID : MEMBER_USER_ID,
          email: activeRole === 'admin' ? 'admin@acme.test' : 'member@acme.test',
          tenant_id: TENANT_ID,
          workspace_role: activeRole,
          role: 'user',
          permissions: customPermissions,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/rest/v1/team_members')) {
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (url.includes('/rest/v1/whatsapp_accounts')) {
      return new Response(JSON.stringify({ business_id: 'waba-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (url.includes('/rest/v1/templates')) {
      return new Response(JSON.stringify([{ id: 'tpl-1', name: 'welcome', status: 'APPROVED' }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/groups')) {
      return new Response(JSON.stringify([{ id: 'grp-1', name: 'VIP' }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/group_contacts')) {
      return new Response(
        JSON.stringify([{ group_id: 'grp-1', contact_id: 'c-1', contacts: { id: 'c-1', name: 'Alice' } }]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/rest/v1/campaigns')) {
      return new Response(
        JSON.stringify([
          { id: 'camp-running', name: 'Live Run', status: 'completed', templates: { name: 'welcome' } },
          { id: 'camp-partial', name: 'Partial Run', status: 'running', templates: { name: 'welcome' } },
          { id: 'camp-failed', name: 'Failed Run', status: 'running', templates: { name: 'welcome' } },
          { id: 'camp-done', name: 'Done Run', status: 'running', templates: { name: 'welcome' } },
          { id: 'camp-sched', name: 'Scheduled', status: 'scheduled', templates: { name: 'welcome' } },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/rest/v1/messages')) {
      return new Response(
        JSON.stringify([
          { campaign_id: 'camp-running', status: 'pending' },
          { campaign_id: 'camp-running', status: 'sent' },
          { campaign_id: 'camp-partial', status: 'delivered' },
          { campaign_id: 'camp-partial', status: 'failed' },
          { campaign_id: 'camp-failed', status: 'failed' },
          { campaign_id: 'camp-done', status: 'read' },
          { campaign_id: 'camp-done', status: 'delivered' },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  // 1. Verify private, no-store headers on /api/templates, /api/groups, /api/groups/contacts, /api/campaigns
  type GetHandler = (req: Request) => Promise<Response>;
  const loadGet = async (modPath: string): Promise<GetHandler> => {
    const mod = (await import(modPath)) as unknown as { GET?: GetHandler; default?: { GET?: GetHandler } };
    return (mod.GET || mod.default?.GET)!;
  };

  const templatesGET = await loadGet('../src/app/api/templates/route');
  const groupsGET = await loadGet('../src/app/api/groups/route');
  const groupContactsGET = await loadGet('../src/app/api/groups/contacts/route');
  const campaignsGET = await loadGet('../src/app/api/campaigns/route');

  const adminHeaders = { 'x-tenant-id': TENANT_ID, 'x-user-id': ADMIN_USER_ID };

  const tplRes = await templatesGET(new Request('http://localhost:3000/api/templates', { headers: adminHeaders }));
  assert.equal(tplRes.status, 200);
  assert.equal(tplRes.headers.get('cache-control'), 'private, no-store');

  const grpRes = await groupsGET(new Request('http://localhost:3000/api/groups', { headers: adminHeaders }));
  assert.equal(grpRes.status, 200);
  assert.equal(grpRes.headers.get('cache-control'), 'private, no-store');

  const gcRes = await groupContactsGET(
    new Request('http://localhost:3000/api/groups/contacts?groupIds=grp-1', { headers: adminHeaders })
  );
  assert.equal(gcRes.status, 200);
  assert.equal(gcRes.headers.get('cache-control'), 'private, no-store');

  const campRes = await campaignsGET(new Request('http://localhost:3000/api/campaigns?page=1&pageSize=50', { headers: adminHeaders }));
  assert.equal(campRes.status, 200);
  assert.equal(campRes.headers.get('cache-control'), 'private, no-store');
  const campBody = await campRes.json();
  assert.equal(campBody.page, 1);
  assert.equal(campBody.pageSize, 50);
  assert.equal(campBody.hasMore, false);

  const byId = new Map(campBody.data.map((c: { id: string; status: string; stats: { total: number; sent: number; delivered: number; read: number; failed: number; pending: number } }) => [c.id, c]));
  assert.equal((byId.get('camp-running') as { status: string }).status, 'running');
  assert.equal((byId.get('camp-partial') as { status: string }).status, 'partial_success');
  assert.equal((byId.get('camp-failed') as { status: string }).status, 'failed');
  assert.equal((byId.get('camp-done') as { status: string }).status, 'completed');
  assert.equal((byId.get('camp-sched') as { status: string }).status, 'scheduled');
  console.log('PASS 1: All 4 tenant APIs return private, no-store & canonical campaign status reconciliation verified');

  // 2. Verify SSR/API RBAC via getUserWorkspaceAuthServer & GET /api/campaigns
  const teamsMod = (await import('../src/lib/server/teams')) as unknown as {
    getUserWorkspaceAuthServer: (u: string, t: string) => Promise<{ isAuthorized: boolean; permissions: Record<string, boolean> }>;
    default?: { getUserWorkspaceAuthServer: (u: string, t: string) => Promise<{ isAuthorized: boolean; permissions: Record<string, boolean> }> };
  };
  const getAuth = teamsMod.getUserWorkspaceAuthServer || teamsMod.default!.getUserWorkspaceAuthServer;

  // Team member default permissions: campaigns_view = false
  activeRole = 'member';
  customPermissions = null;
  const memberAuth = await getAuth(MEMBER_USER_ID, TENANT_ID);
  assert.equal(memberAuth.isAuthorized, true);
  assert.equal(memberAuth.permissions.campaigns_view, false);
  assert.equal(memberAuth.permissions.contacts_view, true);
  assert.equal(memberAuth.permissions.templates_view, true);

  const deniedCampRes = await campaignsGET(
    new Request('http://localhost:3000/api/campaigns?page=1', {
      headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': MEMBER_USER_ID },
    })
  );
  assert.equal(deniedCampRes.status, 403);

  // Workspace Admin: full access
  activeRole = 'admin';
  const adminAuth = await getAuth(ADMIN_USER_ID, TENANT_ID);
  assert.equal(adminAuth.isAuthorized, true);
  assert.equal(adminAuth.permissions.campaigns_view, true);
  assert.equal(adminAuth.permissions.contacts_view, true);
  assert.equal(adminAuth.permissions.templates_view, true);

  // Platform Admin: full access
  activeRole = 'platform_admin';
  const platformAuth = await getAuth(PLATFORM_ADMIN_ID, TENANT_ID);
  assert.equal(platformAuth.isAuthorized, true);
  assert.equal(platformAuth.permissions.campaigns_view, true);
  console.log('PASS 2: RBAC verified for Team Member, Workspace Admin, and Platform Admin');

  // 3. Verify invitations client deduplication & invalidation
  const invMod = (await import('../src/lib/user-invitations-client')) as unknown as {
    fetchUserInvitationsClient: (opts?: { userKey?: string | null; force?: boolean } | boolean) => Promise<Array<{ id: string }>>;
    invalidateUserInvitationsCache: () => void;
    default?: {
      fetchUserInvitationsClient: (opts?: { userKey?: string | null; force?: boolean } | boolean) => Promise<Array<{ id: string }>>;
      invalidateUserInvitationsCache: () => void;
    };
  };
  const fetchInv = invMod.fetchUserInvitationsClient || invMod.default!.fetchUserInvitationsClient;
  const invalidateInv = invMod.invalidateUserInvitationsCache || invMod.default!.invalidateUserInvitationsCache;

  invitationsFetchCount = 0;
  // Simultaneous calls from WorkspaceSwitcher + PendingInvitationsCard for same authenticated user -> 1 network request
  const [list1, list2] = await Promise.all([
    fetchInv({ userKey: ADMIN_USER_ID }),
    fetchInv({ userKey: ADMIN_USER_ID }),
  ]);
  assert.equal(invitationsFetchCount, 1);
  assert.equal(list1.length, 1);
  assert.equal(list2.length, 1);

  // Cached hit for same user -> still 1 network request
  const list3 = await fetchInv({ userKey: ADMIN_USER_ID });
  assert.equal(invitationsFetchCount, 1);
  assert.equal(list3.length, 1);

  // After accept/decline/revoke invalidation -> fetches fresh list
  invalidateInv();
  await fetchInv({ userKey: ADMIN_USER_ID });
  assert.equal(invitationsFetchCount, 2);
  console.log('PASS 3: Invitations client in-flight deduplication, TTL reuse, and mutation invalidation verified');

  console.log('ALL PHASE 1 & PHASE 2 REGRESSION TESTS PASSED');
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
