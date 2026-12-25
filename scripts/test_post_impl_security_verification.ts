/**
 * Focused Post-Implementation Security Verification Tests:
 * 1. Campaign Redis cache isolation across two Team Members in different teams + cross-tenant + fail-closed auth
 * 2. Invitations client cache isolation across logout/login, account switching, concurrent requests, and stale in-flight races
 * 3. Canonical team feature gating parity between isFeatureAllowed(tenantId, 'teams') and isFeatureAllowedForPlan()
 */
import assert from 'node:assert/strict';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_A = 'aaaa1111-1111-4111-8111-111111111111';
const MEMBER_TEAM_SALES_ALLOWED = 'bbbb1111-1111-4111-8111-111111111111';
const MEMBER_TEAM_SUPPORT_DENIED = 'cccc1111-1111-4111-8111-111111111111';
const MEMBER_TEAM_SUPPORT_ALLOWED = 'dddd1111-1111-4111-8111-111111111111';
const MEMBER_TENANT_B_ALLOWED = 'eeee2222-2222-4222-8222-222222222222';

const TEAM_SALES = '99991111-1111-4111-8111-111111111111';
const TEAM_SUPPORT = '99992222-2222-4222-8222-222222222222';

async function main() {
  const usersDb: Record<string, {
    id: string;
    email: string;
    tenant_id: string;
    workspace_role: string;
    role: string;
    permissions: Record<string, boolean> | null;
    teams: string[];
  }> = {
    [ADMIN_A]: {
      id: ADMIN_A,
      email: 'admin@tenant-a.test',
      tenant_id: TENANT_A,
      workspace_role: 'admin',
      role: 'user',
      permissions: null,
      teams: [],
    },
    [MEMBER_TEAM_SALES_ALLOWED]: {
      id: MEMBER_TEAM_SALES_ALLOWED,
      email: 'sales@tenant-a.test',
      tenant_id: TENANT_A,
      workspace_role: 'member',
      role: 'user',
      permissions: { campaigns_view: true },
      teams: [TEAM_SALES],
    },
    [MEMBER_TEAM_SUPPORT_DENIED]: {
      id: MEMBER_TEAM_SUPPORT_DENIED,
      email: 'support-restricted@tenant-a.test',
      tenant_id: TENANT_A,
      workspace_role: 'member',
      role: 'user',
      permissions: { campaigns_view: false },
      teams: [TEAM_SUPPORT],
    },
    [MEMBER_TEAM_SUPPORT_ALLOWED]: {
      id: MEMBER_TEAM_SUPPORT_ALLOWED,
      email: 'support-lead@tenant-a.test',
      tenant_id: TENANT_A,
      workspace_role: 'member',
      role: 'user',
      permissions: { campaigns_view: true },
      teams: [TEAM_SUPPORT],
    },
    [MEMBER_TENANT_B_ALLOWED]: {
      id: MEMBER_TENANT_B_ALLOWED,
      email: 'lead@tenant-b.test',
      tenant_id: TENANT_B,
      workspace_role: 'member',
      role: 'user',
      permissions: { campaigns_view: true },
      teams: [],
    },
  };

  let mockTenantPlan: string | null = 'starter';
  let mockTenantSubStatus: string | null = null;
  let activeApiInvitationsUser = 'user-a';
  const slowGate: { resolve: (() => void) | null } = { resolve: null };
  let apiInvitationsCallCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);

    if (url.includes('/api/user/invitations')) {
      apiInvitationsCallCount += 1;
      const capturedUser = activeApiInvitationsUser;
      if (capturedUser === 'user-a-slow') {
        await new Promise<void>((resolve) => {
          slowGate.resolve = resolve;
        });
      }
      return new Response(
        JSON.stringify({
          invitations: [
            {
              id: `inv-${capturedUser}`,
              token: `tok-${capturedUser}`,
              tenant_id: TENANT_A,
              workspace_name: `Workspace for ${capturedUser}`,
              email: `${capturedUser}@acme.test`,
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
      const idMatch = url.match(/id=eq\.([^&]+)/);
      const userId = idMatch ? decodeURIComponent(idMatch[1]) : '';
      const user = usersDb[userId] || null;
      return new Response(JSON.stringify(user), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/team_members')) {
      const userMatch = url.match(/user_id=eq\.([^&]+)/);
      const userId = userMatch ? decodeURIComponent(userMatch[1]) : '';
      const user = usersDb[userId];
      const rows = (user?.teams || []).map((team_id) => ({ team_id }));
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/tenants')) {
      return new Response(
        JSON.stringify({ plan_type: mockTenantPlan, subscription_status: mockTenantSubStatus }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/rest/v1/workspace_invitations')) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/campaigns')) {
      const tenantMatch = url.match(/tenant_id=eq\.([^&]+)/);
      const tenantId = tenantMatch ? decodeURIComponent(tenantMatch[1]) : '';
      const rows =
        tenantId === TENANT_A
          ? [{ id: 'camp-a-1', tenant_id: TENANT_A, name: 'Tenant A Launch', status: 'completed' }]
          : tenantId === TENANT_B
            ? [{ id: 'camp-b-1', tenant_id: TENANT_B, name: 'Tenant B Launch', status: 'completed' }]
            : [];
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/messages')) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  // ── TEST 1: Campaign Redis Cache Isolation (two Team Members in different teams + warm cache) ──
  const queueMod = (await import('../src/lib/queue')) as unknown as {
    connection: Record<string, unknown>;
    default?: { connection: Record<string, unknown> };
  };
  const redisConn = queueMod.connection || queueMod.default!.connection;
  const fakeRedis = new Map<string, string>();
  Object.defineProperty(redisConn, 'status', {
    get: () => 'ready',
    set: () => {},
    configurable: true,
  });
  redisConn.get = async (key: string) => fakeRedis.get(key) ?? null;
  redisConn.set = async (key: string, val: string) => {
    fakeRedis.set(key, val);
    return 'OK';
  };

  type GetHandler = (req: Request) => Promise<Response>;
  const campaignsMod = (await import('../src/app/api/campaigns/route')) as unknown as {
    GET?: GetHandler;
    default?: { GET?: GetHandler };
  };
  const campaignsGET = (campaignsMod.GET || campaignsMod.default?.GET)!;

  // 1a. Team Member A (team_sales, campaigns_view: true) warms Redis cache for TENANT_A
  const salesRes = await campaignsGET(
    new Request('http://localhost:3000/api/campaigns?page=1&pageSize=50', {
      headers: { 'x-tenant-id': TENANT_A, 'x-user-id': MEMBER_TEAM_SALES_ALLOWED },
    })
  );
  assert.equal(salesRes.status, 200);
  const salesBody = await salesRes.json();
  assert.equal(salesBody.data.length, 1);
  assert.equal(salesBody.data[0].id, 'camp-a-1');
  assert.equal(fakeRedis.has(`campaigns:${TENANT_A}:p1:ps50`), true);

  // 1b. Team Member B (team_support, campaigns_view: false) hits endpoint WHILE cache is warm -> MUST get 403
  const supportDeniedRes = await campaignsGET(
    new Request('http://localhost:3000/api/campaigns?page=1&pageSize=50', {
      headers: { 'x-tenant-id': TENANT_A, 'x-user-id': MEMBER_TEAM_SUPPORT_DENIED },
    })
  );
  assert.equal(supportDeniedRes.status, 403);

  // 1c. Team Member C (team_support, campaigns_view: true) gets identical canonical workspace-wide dataset as Admin
  const [supportAllowedRes, adminRes] = await Promise.all([
    campaignsGET(
      new Request('http://localhost:3000/api/campaigns?page=1&pageSize=50', {
        headers: { 'x-tenant-id': TENANT_A, 'x-user-id': MEMBER_TEAM_SUPPORT_ALLOWED },
      })
    ),
    campaignsGET(
      new Request('http://localhost:3000/api/campaigns?page=1&pageSize=50', {
        headers: { 'x-tenant-id': TENANT_A, 'x-user-id': ADMIN_A },
      })
    ),
  ]);
  assert.equal(supportAllowedRes.status, 200);
  assert.equal(adminRes.status, 200);
  assert.deepEqual(await supportAllowedRes.json(), await adminRes.json());

  // 1d. Fail-closed: missing x-user-id MUST return 401 (never bypass RBAC into warm cache)
  const missingUserRes = await campaignsGET(
    new Request('http://localhost:3000/api/campaigns?page=1&pageSize=50', {
      headers: { 'x-tenant-id': TENANT_A },
    })
  );
  assert.equal(missingUserRes.status, 401);

  // 1e. Cross-tenant isolation: Tenant B member NEVER sees Tenant A's warm cache
  const tenantBRes = await campaignsGET(
    new Request('http://localhost:3000/api/campaigns?page=1&pageSize=50', {
      headers: { 'x-tenant-id': TENANT_B, 'x-user-id': MEMBER_TENANT_B_ALLOWED },
    })
  );
  assert.equal(tenantBRes.status, 200);
  const tenantBBody = await tenantBRes.json();
  assert.equal(tenantBBody.data.length, 1);
  assert.equal(tenantBBody.data[0].id, 'camp-b-1');
  console.log('PASS 1: Campaign Redis cache isolation verified across different teams, admins, missing userId, and cross-tenant');

  // ── TEST 2: Invitations Client Cache Isolation & Race Safety ──
  const invClientMod = (await import('../src/lib/user-invitations-client')) as unknown as {
    fetchUserInvitationsClient: (opts?: { userKey?: string | null; force?: boolean }) => Promise<Array<{ id: string }>>;
    clearUserInvitationsCache: () => void;
    invalidateUserInvitationsCache: () => void;
    default?: {
      fetchUserInvitationsClient: (opts?: { userKey?: string | null; force?: boolean }) => Promise<Array<{ id: string }>>;
      clearUserInvitationsCache: () => void;
      invalidateUserInvitationsCache: () => void;
    };
  };
  const fetchInv = invClientMod.fetchUserInvitationsClient || invClientMod.default!.fetchUserInvitationsClient;
  const clearInv = invClientMod.clearUserInvitationsCache || invClientMod.default!.clearUserInvitationsCache;
  const invalidateInv = invClientMod.invalidateUserInvitationsCache || invClientMod.default!.invalidateUserInvitationsCache;

  clearInv();
  apiInvitationsCallCount = 0;

  // 2a. User A concurrent dedup + cache hit
  activeApiInvitationsUser = 'user-a';
  const [a1, a2] = await Promise.all([
    fetchInv({ userKey: 'user-a' }),
    fetchInv({ userKey: 'user-a' }),
  ]);
  assert.equal(apiInvitationsCallCount, 1);
  assert.equal(a1[0].id, 'inv-user-a');
  assert.equal(a2[0].id, 'inv-user-a');

  // 2b. Account switch to User B -> MUST NOT return User A's cached invitations
  activeApiInvitationsUser = 'user-b';
  const b1 = await fetchInv({ userKey: 'user-b' });
  assert.equal(apiInvitationsCallCount, 2);
  assert.equal(b1[0].id, 'inv-user-b');

  // 2c. Logout + Login as User C -> clears cache and fetches User C
  clearInv();
  activeApiInvitationsUser = 'user-c';
  const c1 = await fetchInv({ userKey: 'user-c' });
  assert.equal(apiInvitationsCallCount, 3);
  assert.equal(c1[0].id, 'inv-user-c');

  // 2d. In-flight stale write-back protection: User A starts slow fetch, logs out & User B logs in before User A finishes
  clearInv();
  activeApiInvitationsUser = 'user-a-slow';
  const slowPromiseA = fetchInv({ userKey: 'user-a' });
  await new Promise((r) => setTimeout(r, 5));

  // Logout & login as User B while User A's request is still pending
  clearInv();
  activeApiInvitationsUser = 'user-b';
  const bFresh = await fetchInv({ userKey: 'user-b' });
  assert.equal(bFresh[0].id, 'inv-user-b');

  // Now let User A's stale request resolve late — it MUST NOT overwrite User B's cache!
  slowGate.resolve?.();
  await slowPromiseA;
  const bAfterRace = await fetchInv({ userKey: 'user-b' });
  assert.equal(bAfterRace[0].id, 'inv-user-b');

  // 2e. Accept/decline/revoke/workspace switch invalidation forces fresh fetch
  const countBeforeInvalidate = apiInvitationsCallCount;
  invalidateInv();
  await fetchInv({ userKey: 'user-b' });
  assert.equal(apiInvitationsCallCount, countBeforeInvalidate + 1);

  // 2f. Anonymous/unhydrated userKey never reads cached user data
  activeApiInvitationsUser = 'anon-check';
  const anonList = await fetchInv({ userKey: null });
  assert.equal(anonList[0].id, 'inv-anon-check');

  // 2g. /api/user/invitations route explicitly sets Cache-Control: private, no-store
  const invApiMod = (await import('../src/app/api/user/invitations/route')) as unknown as {
    GET?: GetHandler;
    default?: { GET?: GetHandler };
  };
  const invApiGET = (invApiMod.GET || invApiMod.default?.GET)!;
  const invApiRes = await invApiGET(
    new Request('http://localhost:3000/api/user/invitations', {
      headers: { 'x-user-id': ADMIN_A },
    })
  );
  assert.equal(invApiRes.status, 200);
  assert.equal(invApiRes.headers.get('cache-control'), 'private, no-store');
  console.log('PASS 2: Invitations client cache isolation, logout/switch, stale race protection, and no-store headers verified');

  // ── TEST 3: Canonical Team Feature Gating Parity ──
  const limitsMod = (await import('../src/lib/limits')) as unknown as {
    isFeatureAllowed: (
      tenantId: string,
      feature: 'teams',
      preloadedTenant?: { plan_type?: string | null; subscription_status?: string | null } | null
    ) => Promise<boolean>;
    default?: {
      isFeatureAllowed: (
        tenantId: string,
        feature: 'teams',
        preloadedTenant?: { plan_type?: string | null; subscription_status?: string | null } | null
      ) => Promise<boolean>;
    };
  };
  const plansMod = (await import('../src/lib/plans')) as unknown as {
    isFeatureAllowedForPlan: (planType: string | null | undefined, feature: 'teams') => boolean;
    default?: {
      isFeatureAllowedForPlan: (planType: string | null | undefined, feature: 'teams') => boolean;
    };
  };
  const isFeatureAllowed = limitsMod.isFeatureAllowed || limitsMod.default!.isFeatureAllowed;
  const isFeatureAllowedForPlan = plansMod.isFeatureAllowedForPlan || plansMod.default!.isFeatureAllowedForPlan;

  const matrix: Array<{ plan: string | null | undefined; subStatus: string | null; expected: boolean }> = [
    { plan: 'starter', subStatus: null, expected: false },
    { plan: 'starter', subStatus: 'trialing', expected: false },
    { plan: 'starter', subStatus: 'active', expected: false },
    { plan: 'growth', subStatus: 'active', expected: false },
    { plan: 'growth', subStatus: 'trialing', expected: false },
    { plan: 'pro', subStatus: 'active', expected: true },
    { plan: 'pro', subStatus: 'trialing', expected: true },
    { plan: 'PRO', subStatus: 'active', expected: true },
    { plan: ' pro ', subStatus: null, expected: true },
    { plan: '', subStatus: null, expected: false },
    { plan: null, subStatus: null, expected: false },
    { plan: undefined, subStatus: null, expected: false },
    { plan: 'legacy_custom', subStatus: 'active', expected: false },
  ];

  for (const row of matrix) {
    mockTenantPlan = row.plan ?? null;
    mockTenantSubStatus = row.subStatus;
    const fromDb = await isFeatureAllowed(TENANT_A, 'teams');
    const fromPreloaded = await isFeatureAllowed(TENANT_A, 'teams', {
      plan_type: row.plan,
      subscription_status: row.subStatus,
    });
    const fromPure = isFeatureAllowedForPlan(row.plan, 'teams');
    assert.equal(fromDb, row.expected, `DB isFeatureAllowed mismatch for plan=${String(row.plan)}`);
    assert.equal(fromPreloaded, row.expected, `Preloaded isFeatureAllowed mismatch for plan=${String(row.plan)}`);
    assert.equal(fromPure, row.expected, `Pure isFeatureAllowedForPlan mismatch for plan=${String(row.plan)}`);
  }
  console.log('PASS 3: Canonical team feature gating verified with 100% parity across all plans, casing, and trial states');

  console.log('ALL POST-IMPLEMENTATION SECURITY VERIFICATION TESTS PASSED');
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
