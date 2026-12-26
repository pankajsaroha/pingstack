/**
 * Focused Regression Tests for Inbox P0 Deployment Blockers:
 * 1. PostgreSQL view security definitions & privileges in 20260920000000_optimize_conversations_view.sql
 * 2. Batched getConversationAssignmentsServer() across multiple chunks + UUID-only filtering
 * 3. Successful zero-assignments result (empty Map without error)
 * 4. Propagated DB failures in first batch AND later batch
 * 5. Fail-closed Team Member behavior when assignment lookup fails (SSR loader, /api/chat/conversations, /api/chat/unread-count)
 * 6. Workspace Admin & Team A/B isolation preserved when assignment lookup succeeds or fails
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MEMBER_TEAM_B_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TEAM_A_ID = '11111111-1111-4111-8111-111111111111';
const TEAM_B_ID = '22222222-2222-4222-8222-222222222222';
const UNKNOWN_PHONE = '919999888877';

function makeUuid(index: number): string {
  return `00000001-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function parseInFilter(decodedUrl: string, col: string): string[] {
  const regex = new RegExp(`(?:^|[?&])${col}=in\\.\\(([^)]+)\\)`);
  const m = decodedUrl.match(regex);
  if (!m) return [];
  return m[1].split(',').map((s) => s.replace(/^"|"$/g, '').trim()).filter(Boolean);
}

function testMigrationSqlSecurity() {
  const sqlPath = path.resolve(
    process.cwd(),
    'supabase/migrations/20260920000000_optimize_conversations_view.sql'
  );
  const sql = fs.readFileSync(sqlPath, 'utf8');

  // 1. security_invoker = true on all 3 views
  assert.match(
    sql,
    /CREATE\s+OR\s+REPLACE\s+VIEW\s+public\.conversations_view\s+WITH\s*\(\s*security_invoker\s*=\s*true\s*\)\s+AS/i,
    'public.conversations_view must declare WITH (security_invoker = true)'
  );
  assert.match(
    sql,
    /CREATE\s+OR\s+REPLACE\s+VIEW\s+public\.active_conversation_contacts_view\s+WITH\s*\(\s*security_invoker\s*=\s*true\s*\)\s+AS/i,
    'public.active_conversation_contacts_view must declare WITH (security_invoker = true)'
  );
  assert.match(
    sql,
    /ALTER\s+VIEW\s+public\.unread_counts_view\s+SET\s*\(\s*security_invoker\s*=\s*true\s*\)\s*;/i,
    'public.unread_counts_view must set security_invoker = true'
  );

  // 2. Preserve exact columns, tenant-scoped DISTINCT ON, and predicates
  assert.match(sql, /SELECT\s+DISTINCT\s+ON\s*\(\s*tenant_id\s*,\s*contact_id\s*\)/i);
  assert.match(sql, /WHERE\s+contact_id\s+IS\s+NOT\s+NULL/i);
  assert.match(sql, /ORDER\s+BY\s+tenant_id\s*,\s*contact_id\s*,\s*created_at\s+DESC\s*,\s*id\s+DESC/i);
  assert.match(sql, /AND\s*\(\s*direction\s*=\s*'inbound'\s+OR\s+campaign_id\s+IS\s+NULL\s*\)/i);

  // 3. Explicit REVOKE from PUBLIC, anon, authenticated & GRANT SELECT only to service_role
  for (const view of [
    'public.conversations_view',
    'public.active_conversation_contacts_view',
    'public.unread_counts_view',
  ]) {
    const escaped = view.replace('.', '\\.');
    assert.match(
      sql,
      new RegExp(`REVOKE\\s+ALL\\s+ON\\s+${escaped}\\s+FROM\\s+PUBLIC\\s*,\\s*anon\\s*,\\s*authenticated\\s*;`, 'i'),
      `Missing REVOKE ALL FROM PUBLIC, anon, authenticated for ${view}`
    );
    assert.match(
      sql,
      new RegExp(`GRANT\\s+SELECT\\s+ON\\s+${escaped}\\s+TO\\s+service_role\\s*;`, 'i'),
      `Missing GRANT SELECT TO service_role for ${view}`
    );
    assert.doesNotMatch(
      sql,
      new RegExp(`GRANT\\s+[^;]*ON\\s+${escaped}\\s+TO\\s+[^;]*(anon|authenticated|PUBLIC)`, 'i'),
      `Unexpected non-service_role GRANT found for ${view}`
    );
  }

  console.log('PASS 1: Migration SQL security_invoker, REVOKE, GRANT service_role, and view compatibility verified');
}

async function testBatchedAssignmentsAndFailClosed() {
  const contactUuids = Array.from({ length: 95 }, (_, i) => makeUuid(i + 1));
  const teamAContactId = contactUuids[0];
  const unassignedContactId = contactUuids[1];
  const lastBatchContactId = contactUuids[94];

  let assignmentFailMode: 'none' | 'empty' | 'fail_first_batch' | 'fail_later_batch' = 'none';
  let observedAssignmentBatchSizes: number[] = [];
  let assignmentCallCounter = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const decoded = decodeURIComponent(url);

    if (url.includes('/rest/v1/users')) {
      const m = decoded.match(/(?:^|[?&])id=eq\.([^&]+)/);
      const userId = m ? m[1] : '';
      if (userId === ADMIN_USER_ID) {
        return new Response(
          JSON.stringify({
            id: ADMIN_USER_ID,
            email: 'admin@acme.test',
            tenant_id: TENANT_ID,
            workspace_role: 'admin',
            role: 'user',
            permissions: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          id: MEMBER_TEAM_B_ID,
          email: 'teamb@acme.test',
          tenant_id: TENANT_ID,
          workspace_role: 'member',
          role: 'user',
          permissions: { inbox_view: true },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/rest/v1/team_members')) {
      return new Response(JSON.stringify([{ team_id: TEAM_B_ID }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/conversation_assignments')) {
      const ids = parseInFilter(decoded, 'contact_id');
      // Guard: non-UUID phone strings must NEVER be sent to UUID column conversation_assignments.contact_id
      assert.equal(ids.includes(UNKNOWN_PHONE), false, 'Non-UUID phone passed to conversation_assignments');
      assert.ok(ids.length <= 40, `Expected batch size <= 40, got ${ids.length}`);
      observedAssignmentBatchSizes.push(ids.length);
      assignmentCallCounter += 1;

      if (assignmentFailMode === 'fail_first_batch' && assignmentCallCounter === 1) {
        return new Response(
          JSON.stringify({ code: '57014', message: 'canceling statement due to statement timeout' }),
          { status: 500, headers: { 'content-type': 'application/json' } }
        );
      }

      if (assignmentFailMode === 'fail_later_batch' && assignmentCallCounter >= 2) {
        return new Response(
          JSON.stringify({ code: '57014', message: 'connection lost on later batch' }),
          { status: 500, headers: { 'content-type': 'application/json' } }
        );
      }

      if (assignmentFailMode === 'empty') {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      const rows = [];
      if (ids.includes(teamAContactId)) {
        rows.push({
          id: 'assign-team-a',
          tenant_id: TENANT_ID,
          contact_id: teamAContactId,
          team_id: TEAM_A_ID,
          assigned_user_id: null,
          status: 'open',
          teams: { id: TEAM_A_ID, name: 'Team A', color: '#4F46E5' },
          users: null,
        });
      }
      if (ids.includes(lastBatchContactId)) {
        rows.push({
          id: 'assign-team-b-last',
          tenant_id: TENANT_ID,
          contact_id: lastBatchContactId,
          team_id: TEAM_B_ID,
          assigned_user_id: null,
          status: 'open',
          teams: { id: TEAM_B_ID, name: 'Team B', color: '#10B981' },
          users: null,
        });
      }
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/active_conversation_contacts_view')) {
      const rows = contactUuids.map((id, i) => ({
        tenant_id: TENANT_ID,
        contact_id: id,
        last_active_at: new Date(Date.UTC(2026, 11, 25, 10, 0, i)).toISOString(),
      }));
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/conversations_view')) {
      const ids = parseInFilter(decoded, 'contact_id');
      const rows = ids.map((id) => {
        const idx = contactUuids.indexOf(id);
        return {
          id: `msg-${idx}`,
          tenant_id: TENANT_ID,
          contact_id: id,
          content: `Hello ${idx}`,
          direction: 'inbound',
          status: 'received',
          created_at: new Date(Date.UTC(2026, 11, 25, 10, 0, idx >= 0 ? idx : 0)).toISOString(),
        };
      });
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/contacts')) {
      const ids = parseInFilter(decoded, 'id');
      const rows = ids.map((id) => ({
        id,
        tenant_id: TENANT_ID,
        name: `Contact ${id.slice(-4)}`,
        phone_number: `919000${id.slice(-6)}`,
        created_at: '2026-12-01T00:00:00Z',
      }));
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/unread_counts_view')) {
      return new Response(
        JSON.stringify([
          { tenant_id: TENANT_ID, contact_id: teamAContactId, unread_count: 1 },
          { tenant_id: TENANT_ID, contact_id: unassignedContactId, unread_count: 1 },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/rest/v1/messages')) {
      if (decoded.includes('contact_id=is.null')) {
        return new Response(
          JSON.stringify([
            {
              id: 'msg-unknown',
              tenant_id: TENANT_ID,
              contact_id: null,
              phone_number: UNKNOWN_PHONE,
              direction: 'inbound',
              status: 'received',
              content: 'Unknown hello',
              campaign_id: null,
              created_at: '2026-12-25T11:00:00Z',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify([
          { contact_id: teamAContactId, phone_number: '919000000001' },
          { contact_id: unassignedContactId, phone_number: '919000000002' },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const teamsMod = (await import('../src/lib/server/teams')) as unknown as {
    getConversationAssignmentsServer: (tenantId: string, contactIds: string[]) => Promise<Map<string, { team_id?: string | null }>>;
    default?: {
      getConversationAssignmentsServer: (tenantId: string, contactIds: string[]) => Promise<Map<string, { team_id?: string | null }>>;
    };
  };
  const getAssignments = teamsMod.getConversationAssignmentsServer || teamsMod.default!.getConversationAssignmentsServer;

  const chatMod = (await import('../src/lib/server/chat')) as unknown as {
    getConversationsPageServer: (opts: {
      tenantId: string;
      userId?: string;
      teamId?: string | null;
      limit?: number;
    }) => Promise<{ conversations: Array<{ contact: { id: string }; assignment?: { team_id?: string | null } | null }> }>;
    default?: {
      getConversationsPageServer: (opts: {
        tenantId: string;
        userId?: string;
        teamId?: string | null;
        limit?: number;
      }) => Promise<{ conversations: Array<{ contact: { id: string }; assignment?: { team_id?: string | null } | null }> }>;
    };
  };
  const getConversationsPageServer = chatMod.getConversationsPageServer || chatMod.default!.getConversationsPageServer;

  type GetHandler = (req: Request) => Promise<Response>;
  const convApiMod = (await import('../src/app/api/chat/conversations/route')) as unknown as {
    GET?: GetHandler;
    default?: { GET?: GetHandler };
  };
  const convApiGET = (convApiMod.GET || convApiMod.default?.GET)!;

  const unreadApiMod = (await import('../src/app/api/chat/unread-count/route')) as unknown as {
    GET?: GetHandler;
    default?: { GET?: GetHandler };
  };
  const unreadApiGET = (unreadApiMod.GET || unreadApiMod.default?.GET)!;

  // 2a. Multi-batch lookup (95 UUIDs + non-UUID phone + duplicate UUID -> 3 batches: 40, 40, 15)
  assignmentFailMode = 'none';
  observedAssignmentBatchSizes = [];
  assignmentCallCounter = 0;
  const mapAll = await getAssignments(TENANT_ID, [...contactUuids, UNKNOWN_PHONE, teamAContactId]);
  assert.deepEqual([...observedAssignmentBatchSizes].sort((a, b) => b - a), [40, 40, 15]);
  assert.equal(mapAll.get(teamAContactId)?.team_id, TEAM_A_ID);
  assert.equal(mapAll.get(lastBatchContactId)?.team_id, TEAM_B_ID);
  assert.equal(mapAll.size, 2);
  console.log('PASS 2: Multi-batch assignment lookup (40/40/15) & non-UUID filtering verified');

  // 2b. Successful zero-assignments result (empty Map without throwing)
  assignmentFailMode = 'empty';
  observedAssignmentBatchSizes = [];
  assignmentCallCounter = 0;
  const emptyMap = await getAssignments(TENANT_ID, contactUuids);
  assert.equal(emptyMap.size, 0);
  assert.deepEqual([...observedAssignmentBatchSizes].sort((a, b) => b - a), [40, 40, 15]);
  console.log('PASS 3: Empty successful assignment result returns empty Map cleanly');

  // 2c. Database failure in FIRST batch propagates error
  assignmentFailMode = 'fail_first_batch';
  assignmentCallCounter = 0;
  await assert.rejects(
    () => getAssignments(TENANT_ID, contactUuids),
    /Assignment lookup failed/
  );

  // 2d. Database failure in LATER batch (batch 2 of 3) propagates error
  assignmentFailMode = 'fail_later_batch';
  assignmentCallCounter = 0;
  await assert.rejects(
    () => getAssignments(TENANT_ID, contactUuids),
    /Assignment lookup failed/
  );
  console.log('PASS 4: Database failures in first batch and later batch both propagate errors');

  // 2e. Team B member FAILS CLOSED when assignment lookup fails (first batch & later batch)
  for (const mode of ['fail_first_batch', 'fail_later_batch'] as const) {
    assignmentFailMode = mode;
    assignmentCallCounter = 0;
    await assert.rejects(
      () => getConversationsPageServer({ tenantId: TENANT_ID, userId: MEMBER_TEAM_B_ID, limit: 100 }),
      /Assignment lookup failed/,
      `Team B SSR loader must fail closed on ${mode}`
    );

    assignmentCallCounter = 0;
    const apiErrRes = await convApiGET(
      new Request('http://localhost:3000/api/chat/conversations?paginated=1&limit=100', {
        headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': MEMBER_TEAM_B_ID },
      })
    );
    assert.equal(apiErrRes.status, 500, `Team B API must return 500 (fail closed) on ${mode}`);
  }

  // Team B member unread-count also fails closed (0 leaked Team A unread counts) on assignment failure
  assignmentFailMode = 'fail_first_batch';
  assignmentCallCounter = 0;
  const unreadErrRes = await unreadApiGET(
    new Request('http://localhost:3000/api/chat/unread-count', {
      headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': MEMBER_TEAM_B_ID },
    })
  );
  const unreadErrBody = await unreadErrRes.json();
  assert.equal(unreadErrBody.count, 0);
  assert.deepEqual(unreadErrBody.contactIds, []);
  console.log('PASS 5: Team B fails closed across SSR loader, /api/chat/conversations, and /api/chat/unread-count');

  // 2f. Normal Team B isolation when assignment lookup succeeds: sees Unassigned + Team B + Unknown, NOT Team A
  assignmentFailMode = 'none';
  assignmentCallCounter = 0;
  const teamBOk = await getConversationsPageServer({ tenantId: TENANT_ID, userId: MEMBER_TEAM_B_ID, limit: 100 });
  const teamBOkIds = teamBOk.conversations.map((c) => c.contact.id);
  assert.equal(teamBOkIds.includes(teamAContactId), false, 'Team B must not see Team A conversation');
  assert.equal(teamBOkIds.includes(lastBatchContactId), true, 'Team B must see Team B conversation from batch 3');
  assert.equal(teamBOkIds.includes(unassignedContactId), true, 'Team B must see unassigned conversation');
  assert.equal(teamBOkIds.includes(UNKNOWN_PHONE), true, 'Team B must see unknown-number conversation');

  // 2g. Workspace Admin behavior unchanged: sees ALL conversations (including Team A) when lookup succeeds OR fails
  assignmentFailMode = 'none';
  assignmentCallCounter = 0;
  const adminOk = await getConversationsPageServer({ tenantId: TENANT_ID, userId: ADMIN_USER_ID, limit: 100 });
  assert.equal(adminOk.conversations.some((c) => c.contact.id === teamAContactId), true);
  assert.equal(
    adminOk.conversations.find((c) => c.contact.id === teamAContactId)?.assignment?.team_id,
    TEAM_A_ID
  );

  assignmentFailMode = 'fail_first_batch';
  assignmentCallCounter = 0;
  const adminDegraded = await getConversationsPageServer({ tenantId: TENANT_ID, userId: ADMIN_USER_ID, limit: 100 });
  assert.equal(
    adminDegraded.conversations.some((c) => c.contact.id === teamAContactId),
    true,
    'Workspace Admin retains full workspace conversation access even if assignment metadata fails'
  );
  console.log('PASS 6: Team A/B isolation & Workspace Admin behavior verified');
}

async function main() {
  testMigrationSqlSecurity();
  await testBatchedAssignmentsAndFailClosed();
  console.log('ALL DEPLOYMENT BLOCKER REGRESSION TESTS PASSED');
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
