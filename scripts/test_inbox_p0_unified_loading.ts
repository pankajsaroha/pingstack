/**
 * Focused Regression Tests for P0 Inbox Correctness & Performance:
 * 1. contact_id IS NULL (unknown number) appears immediately in SSR at index 0 & matches GET /api/chat/conversations
 * 2. getInitialMessagesServer handles unknown-number IDs safely without Postgres 22P02 UUID errors
 * 3. Saved contact with a newer unlinked inbound message merges cleanly onto the saved contact (no duplicate, combined unread)
 * 4. Campaign-only outbound recipients are excluded until replied; once replied, full campaign history appears
 * 5. >1,000 raw messages (pre-migration fallback) & large campaign broadcasts (post-migration view) do not drop active chats
 * 6. Equal timestamps paginate deterministically via composite cursor (createdAt, id) with zero skips or duplicates
 * 7. Client pagination merge helpers preserve Page 2+ while admitting brand-new conversations on Page 1 poll
 * 8. Team Member RBAC (Team A vs Team B, inbox_view denied, fail-closed missing userId)
 */
import assert from 'node:assert/strict';
import {
  appendPaginatedConversations,
  mergePolledConversations,
  type ConversationLike,
} from '../src/app/(app)/inbox/_hooks/inbox-state-helpers';

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MEMBER_TEAM_B_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MEMBER_NO_INBOX_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const TEAM_A_ID = '11111111-1111-4111-8111-111111111111';
const TEAM_B_ID = '22222222-2222-4222-8222-222222222222';

const CONTACT_OLDER_1 = '00000001-0000-4000-8000-000000000001';
const CONTACT_SAVED_WITH_UNLINKED = '00000002-0000-4000-8000-000000000002';
const CONTACT_CAMPAIGN_ONLY = '00000003-0000-4000-8000-000000000003';
const CONTACT_CAMPAIGN_REPLIED = '00000004-0000-4000-8000-000000000004';
const CONTACT_TEAM_A_ONLY = '00000005-0000-4000-8000-000000000005';
const UNKNOWN_PHONE = '919999888877';
const SAVED_PHONE = '919888777666';

interface MockMsg {
  id: string;
  tenant_id: string;
  contact_id: string | null;
  phone_number: string;
  direction: 'inbound' | 'outbound';
  status: string;
  content: string;
  campaign_id: string | null;
  created_at: string;
}

interface MockContact {
  id: string;
  tenant_id: string;
  name: string;
  phone_number: string;
  created_at: string;
}

function parseRangeHeader(headers: HeadersInit | undefined): { start: number; end: number } | null {
  if (!headers) return null;
  const record = headers instanceof Headers ? Object.fromEntries(headers.entries()) : (headers as Record<string, string>);
  const range = record.Range || record.range;
  if (!range) return null;
  const m = range.match(/(\d+)-(\d+)/);
  if (!m) return null;
  return { start: parseInt(m[1], 10), end: parseInt(m[2], 10) };
}

function parseInFilter(decodedUrl: string, col: string): string[] | null {
  const regex = new RegExp(`${col}=in\\.\\(([^)]+)\\)`);
  const m = decodedUrl.match(regex);
  if (!m) return null;
  return m[1].split(',').map((s) => s.replace(/^"|"$/g, '').trim()).filter(Boolean);
}

async function main() {
  let activeViewEnabled = true;
  let mockContacts: MockContact[] = [];
  let mockMessages: MockMsg[] = [];
  let mockAssignments: Array<{
    id: string;
    tenant_id: string;
    contact_id: string;
    team_id: string | null;
    assigned_user_id: string | null;
    status: string;
    teams?: { id: string; name: string; color: string } | null;
    users?: { id: string; name: string; email: string } | null;
  }> = [];

  const usersDb: Record<string, {
    id: string;
    email: string;
    tenant_id: string;
    workspace_role: string;
    role: string;
    permissions: Record<string, boolean> | null;
    teams: string[];
  }> = {
    [ADMIN_USER_ID]: {
      id: ADMIN_USER_ID,
      email: 'admin@acme.test',
      tenant_id: TENANT_ID,
      workspace_role: 'admin',
      role: 'user',
      permissions: null,
      teams: [],
    },
    [MEMBER_TEAM_B_ID]: {
      id: MEMBER_TEAM_B_ID,
      email: 'teamb@acme.test',
      tenant_id: TENANT_ID,
      workspace_role: 'member',
      role: 'user',
      permissions: { inbox_view: true },
      teams: [TEAM_B_ID],
    },
    [MEMBER_NO_INBOX_ID]: {
      id: MEMBER_NO_INBOX_ID,
      email: 'noinbox@acme.test',
      tenant_id: TENANT_ID,
      workspace_role: 'member',
      role: 'user',
      permissions: { inbox_view: false },
      teams: [],
    },
  };

  function seedScenario1() {
    mockContacts = [
      { id: CONTACT_OLDER_1, tenant_id: TENANT_ID, name: 'Older Chat', phone_number: '919100000001', created_at: '2026-12-01T00:00:00Z' },
      { id: CONTACT_SAVED_WITH_UNLINKED, tenant_id: TENANT_ID, name: 'Pankaj Saved', phone_number: `+${SAVED_PHONE}`, created_at: '2026-12-01T00:00:00Z' },
      { id: CONTACT_CAMPAIGN_ONLY, tenant_id: TENANT_ID, name: 'Broadcast Only', phone_number: '919100000003', created_at: '2026-12-01T00:00:00Z' },
      { id: CONTACT_CAMPAIGN_REPLIED, tenant_id: TENANT_ID, name: 'Broadcast Replied', phone_number: '919100000004', created_at: '2026-12-01T00:00:00Z' },
      { id: CONTACT_TEAM_A_ONLY, tenant_id: TENANT_ID, name: 'Team A Lead', phone_number: '919100000005', created_at: '2026-12-01T00:00:00Z' },
    ];

    mockMessages = [
      // Newest conversation is an UNKNOWN NUMBER (contact_id IS NULL) from days earlier!
      {
        id: 'm-unknown-latest',
        tenant_id: TENANT_ID,
        contact_id: null,
        phone_number: UNKNOWN_PHONE,
        direction: 'inbound',
        status: 'received',
        content: 'Hello from unknown number',
        campaign_id: null,
        created_at: '2026-12-24T12:00:00Z',
      },
      // Saved contact has an OLD linked message AND a NEWER unlinked inbound message
      {
        id: 'm-saved-old',
        tenant_id: TENANT_ID,
        contact_id: CONTACT_SAVED_WITH_UNLINKED,
        phone_number: `+${SAVED_PHONE}`,
        direction: 'inbound',
        status: 'received',
        content: 'Old linked message',
        campaign_id: null,
        created_at: '2026-12-10T10:00:00Z',
      },
      {
        id: 'm-saved-unlinked-new',
        tenant_id: TENANT_ID,
        contact_id: null,
        phone_number: SAVED_PHONE,
        direction: 'inbound',
        status: 'received',
        content: 'Newer unlinked inbound reply',
        campaign_id: null,
        created_at: '2026-12-23T12:00:00Z',
      },
      // Campaign-only contact (MUST be excluded from Inbox even though timestamp is brand new!)
      {
        id: 'm-camp-only',
        tenant_id: TENANT_ID,
        contact_id: CONTACT_CAMPAIGN_ONLY,
        phone_number: '919100000003',
        direction: 'outbound',
        status: 'delivered',
        content: 'Promo blast',
        campaign_id: 'camp-1',
        created_at: '2026-12-25T15:00:00Z',
      },
      // Campaign contact who replied (MUST appear in Inbox, and full campaign history visible)
      {
        id: 'm-camp-out',
        tenant_id: TENANT_ID,
        contact_id: CONTACT_CAMPAIGN_REPLIED,
        phone_number: '919100000004',
        direction: 'outbound',
        status: 'read',
        content: 'Campaign offer',
        campaign_id: 'camp-1',
        created_at: '2026-12-21T09:00:00Z',
      },
      {
        id: 'm-camp-reply',
        tenant_id: TENANT_ID,
        contact_id: CONTACT_CAMPAIGN_REPLIED,
        phone_number: '919100000004',
        direction: 'inbound',
        status: 'read',
        content: 'Interested!',
        campaign_id: null,
        created_at: '2026-12-22T09:00:00Z',
      },
      // Team A restricted conversation
      {
        id: 'm-team-a',
        tenant_id: TENANT_ID,
        contact_id: CONTACT_TEAM_A_ONLY,
        phone_number: '919100000005',
        direction: 'inbound',
        status: 'read',
        content: 'Team A private inquiry',
        campaign_id: null,
        created_at: '2026-12-20T09:00:00Z',
      },
      // Older linked conversation
      {
        id: 'm-older-1',
        tenant_id: TENANT_ID,
        contact_id: CONTACT_OLDER_1,
        phone_number: '919100000001',
        direction: 'inbound',
        status: 'read',
        content: 'Older chat message',
        campaign_id: null,
        created_at: '2026-12-15T09:00:00Z',
      },
    ];

    mockAssignments = [
      {
        id: 'assign-team-a',
        tenant_id: TENANT_ID,
        contact_id: CONTACT_TEAM_A_ONLY,
        team_id: TEAM_A_ID,
        assigned_user_id: null,
        status: 'open',
        teams: { id: TEAM_A_ID, name: 'Sales', color: '#4F46E5' },
        users: null,
      },
    ];
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const decoded = decodeURIComponent(url);
    const range = parseRangeHeader(init?.headers);

    // UUID safety assertion: never allow non-UUID phone number in contact_id.eq. or contacts id=eq.
    assert.equal(
      decoded.includes(`contact_id.eq.${UNKNOWN_PHONE}`) || decoded.includes(`id=eq.${UNKNOWN_PHONE}`),
      false,
      `PostgreSQL 22P02 UUID error risk detected in query: ${decoded}`
    );

    if (url.includes('/rest/v1/users')) {
      const m = decoded.match(/(?:^|[?&])id=eq\.([^&]+)/);
      const userId = m ? m[1] : '';
      return new Response(JSON.stringify(usersDb[userId] || null), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/team_members')) {
      const m = decoded.match(/user_id=eq\.([^&]+)/);
      const userId = m ? m[1] : '';
      const rows = (usersDb[userId]?.teams || []).map((team_id) => ({ team_id }));
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/active_conversation_contacts_view')) {
      if (!activeViewEnabled) {
        return new Response(
          JSON.stringify({ code: '42P01', message: 'relation "public.active_conversation_contacts_view" does not exist' }),
          { status: 404, headers: { 'content-type': 'application/json' } }
        );
      }

      const byContact = new Map<string, { tenant_id: string; contact_id: string; last_active_at: string }>();
      for (const msg of mockMessages) {
        if (!msg.contact_id) continue;
        if (msg.direction !== 'inbound' && msg.campaign_id !== null) continue;
        const prev = byContact.get(msg.contact_id);
        if (!prev || msg.created_at > prev.last_active_at) {
          byContact.set(msg.contact_id, { tenant_id: msg.tenant_id, contact_id: msg.contact_id, last_active_at: msg.created_at });
        }
      }
      let rows = Array.from(byContact.values()).sort((a, b) =>
        b.last_active_at !== a.last_active_at
          ? (b.last_active_at > a.last_active_at ? 1 : -1)
          : (b.contact_id > a.contact_id ? 1 : -1)
      );
      const inIds = parseInFilter(decoded, 'contact_id');
      if (inIds) rows = rows.filter((r) => inIds.includes(r.contact_id));
      if (range) rows = rows.slice(range.start, range.end + 1);
      return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (url.includes('/rest/v1/conversations_view')) {
      const latestByContact = new Map<string, MockMsg>();
      for (const msg of mockMessages) {
        if (!msg.contact_id) continue;
        const prev = latestByContact.get(msg.contact_id);
        if (!prev || msg.created_at > prev.created_at || (msg.created_at === prev.created_at && msg.id > prev.id)) {
          latestByContact.set(msg.contact_id, msg);
        }
      }
      let rows = Array.from(latestByContact.values());
      const inIds = parseInFilter(decoded, 'contact_id');
      if (inIds) rows = rows.filter((r) => r.contact_id && inIds.includes(r.contact_id));
      const lteMatch = decoded.match(/created_at=lte\.([^&]+)/);
      if (lteMatch) {
        const cutoff = lteMatch[1];
        rows = rows.filter((r) => r.created_at <= cutoff);
      }
      rows.sort((a, b) =>
        b.created_at !== a.created_at
          ? (b.created_at > a.created_at ? 1 : -1)
          : (String(b.contact_id) > String(a.contact_id) ? 1 : -1)
      );
      if (range) rows = rows.slice(range.start, range.end + 1);
      return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (url.includes('/rest/v1/unread_counts_view')) {
      const counts = new Map<string, number>();
      for (const msg of mockMessages) {
        if (msg.contact_id && msg.direction === 'inbound' && msg.status === 'received') {
          counts.set(msg.contact_id, (counts.get(msg.contact_id) || 0) + 1);
        }
      }
      const rows = Array.from(counts.entries()).map(([contact_id, unread_count]) => ({
        tenant_id: TENANT_ID,
        contact_id,
        unread_count,
      }));
      return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (url.includes('/rest/v1/contacts')) {
      const isSingle = Boolean(init?.headers && String((init.headers as Record<string, string>).Accept || '').includes('vnd.pgrst.object'));
      let rows = [...mockContacts];
      const eqId = decoded.match(/(?:^|[?&])id=eq\.([^&]+)/);
      if (eqId) rows = rows.filter((c) => c.id === eqId[1]);
      const inIds = parseInFilter(decoded, '(?:^|[?&])id');
      if (inIds) rows = rows.filter((c) => inIds.includes(c.id));
      const orMatch = decoded.match(/or=\(([^)]+)\)/);
      if (orMatch) {
        const conds = orMatch[1].split(',');
        rows = rows.filter((c) =>
          conds.some((cond) => {
            const pm = cond.match(/phone_number\.eq\.(.+)/);
            return pm ? c.phone_number === pm[1] : false;
          })
        );
      }
      return new Response(JSON.stringify(isSingle ? (rows[0] || null) : rows), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/conversation_assignments')) {
      let rows = [...mockAssignments];
      const inIds = parseInFilter(decoded, 'contact_id');
      if (inIds) rows = rows.filter((a) => inIds.includes(a.contact_id));
      return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (url.includes('/rest/v1/messages')) {
      let rows = [...mockMessages];
      if (decoded.includes('contact_id=is.null')) {
        rows = rows.filter((m) => m.contact_id === null);
      }
      const inIds = parseInFilter(decoded, 'contact_id');
      if (inIds) {
        rows = rows.filter((m) => m.contact_id !== null && inIds.includes(m.contact_id));
      }
      if (decoded.includes('direction=eq.inbound')) {
        rows = rows.filter((m) => m.direction === 'inbound');
      }
      if (decoded.includes('status=eq.received')) {
        rows = rows.filter((m) => m.status === 'received');
      }
      if (decoded.includes('or=(direction.eq.inbound,campaign_id.is.null)')) {
        rows = rows.filter((m) => m.direction === 'inbound' || m.campaign_id === null);
      } else {
        const orMatch = decoded.match(/or=\(([^)]+)\)/);
        if (orMatch) {
          const conds = orMatch[1].split(',');
          rows = rows.filter((m) =>
            conds.some((cond) => {
              const cid = cond.match(/contact_id\.eq\.(.+)/);
              if (cid) return m.contact_id === cid[1];
              const ph = cond.match(/phone_number\.eq\.(.+)/);
              if (ph) return m.phone_number === ph[1];
              return false;
            })
          );
        }
      }
      const lteMatch = decoded.match(/created_at=lte\.([^&]+)/);
      if (lteMatch) rows = rows.filter((m) => m.created_at <= lteMatch[1]);

      rows.sort((a, b) => (b.created_at !== a.created_at ? (b.created_at > a.created_at ? 1 : -1) : (b.id > a.id ? 1 : -1)));
      // Simulate PostgREST default 1,000-row cap!
      const start = range ? range.start : 0;
      const end = range ? Math.min(range.end, start + 999) : 999;
      rows = rows.slice(start, end + 1);
      return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const chatMod = (await import('../src/lib/server/chat')) as unknown as {
    getConversationsPageServer: (opts: {
      tenantId: string;
      userId?: string;
      teamId?: string | null;
      limit?: number;
      cursor?: { createdAt: string; id: string } | null;
    }) => Promise<{
      conversations: Array<{ contact: { id: string; name: string }; latestMessage: { id: string; content: string; created_at: string }; unreadCount: number }>;
      hasMore: boolean;
      nextCursor: { createdAt: string; id: string } | null;
      status: string;
    }>;
    getInitialMessagesServer: (tenantId: string, contactId: string, limit?: number) => Promise<Array<{ id: string }>>;
    default?: {
      getConversationsPageServer: (opts: {
        tenantId: string;
        userId?: string;
        teamId?: string | null;
        limit?: number;
        cursor?: { createdAt: string; id: string } | null;
      }) => Promise<{
        conversations: Array<{ contact: { id: string; name: string }; latestMessage: { id: string; content: string; created_at: string }; unreadCount: number }>;
        hasMore: boolean;
        nextCursor: { createdAt: string; id: string } | null;
        status: string;
      }>;
      getInitialMessagesServer: (tenantId: string, contactId: string, limit?: number) => Promise<Array<{ id: string }>>;
    };
  };
  const getConversationsPageServer = chatMod.getConversationsPageServer || chatMod.default!.getConversationsPageServer;
  const getInitialMessagesServer = chatMod.getInitialMessagesServer || chatMod.default!.getInitialMessagesServer;

  type GetHandler = (req: Request) => Promise<Response>;
  const convApiMod = (await import('../src/app/api/chat/conversations/route')) as unknown as {
    GET?: GetHandler;
    default?: { GET?: GetHandler };
  };
  const convApiGET = (convApiMod.GET || convApiMod.default?.GET)!;

  // ── TEST 1: SSR immediately includes contact_id IS NULL at index 0, merges unlinked onto saved contact, excludes campaign-only ──
  seedScenario1();
  activeViewEnabled = true;

  const ssrPage = await getConversationsPageServer({ tenantId: TENANT_ID, userId: ADMIN_USER_ID, limit: 30 });
  assert.equal(ssrPage.status, 'ok');
  const ssrIds = ssrPage.conversations.map((c) => c.contact.id);

  // Expected exact order:
  // 0: UNKNOWN_PHONE (2026-12-24 — contact_id IS NULL!)
  // 1: CONTACT_SAVED_WITH_UNLINKED (2026-12-23 — merged newer unlinked message onto saved contact!)
  // 2: CONTACT_CAMPAIGN_REPLIED (2026-12-22 — campaign broadcast + reply!)
  // 3: CONTACT_TEAM_A_ONLY (2026-12-20)
  // 4: CONTACT_OLDER_1 (2026-12-15)
  // EXCLUDED: CONTACT_CAMPAIGN_ONLY (2026-12-25 broadcast with no reply!)
  assert.deepEqual(ssrIds, [
    UNKNOWN_PHONE,
    CONTACT_SAVED_WITH_UNLINKED,
    CONTACT_CAMPAIGN_REPLIED,
    CONTACT_TEAM_A_ONLY,
    CONTACT_OLDER_1,
  ]);
  assert.equal(ssrPage.conversations[0].unreadCount, 1, 'Unknown-number unread count must be 1');
  assert.equal(
    ssrPage.conversations[1].latestMessage.id,
    'm-saved-unlinked-new',
    'Saved contact must use newer unlinked inbound message as latestMessage'
  );
  assert.equal(
    ssrPage.conversations[1].unreadCount,
    2,
    'Saved contact unread count must sum linked (1) + unlinked (1) unread messages'
  );

  // Verify GET /api/chat/conversations returns the EXACT SAME list & order as SSR (no delayed pop-in!)
  const apiRes = await convApiGET(
    new Request('http://localhost:3000/api/chat/conversations?paginated=1&limit=30', {
      headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': ADMIN_USER_ID },
    })
  );
  assert.equal(apiRes.status, 200);
  assert.equal(apiRes.headers.get('cache-control'), 'private, no-store');
  const apiPayload = await apiRes.json();
  assert.deepEqual(
    apiPayload.conversations.map((c: { contact: { id: string } }) => c.contact.id),
    ssrIds,
    'API poll response must match SSR order identically'
  );

  // Verify getInitialMessagesServer works cleanly for unknown number at index 0 (no 22P02 UUID error!)
  const unknownInitialMsgs = await getInitialMessagesServer(TENANT_ID, UNKNOWN_PHONE, 20);
  assert.deepEqual(unknownInitialMsgs.map((m) => m.id), ['m-unknown-latest']);

  // Verify full campaign history appears for replied campaign contact
  const campaignHistoryMsgs = await getInitialMessagesServer(TENANT_ID, CONTACT_CAMPAIGN_REPLIED, 20);
  assert.deepEqual(campaignHistoryMsgs.map((m) => m.id), ['m-camp-out', 'm-camp-reply']);
  console.log('PASS 1: Unknown-number SSR immediacy, saved-contact unlinked merge, campaign-only exclusion, and campaign reply history verified');

  // ── TEST 2: RBAC (Team B member cannot see Team A chat, 403 on ?teamId=TEAM_A, 403 without inbox_view, 401 missing userId) ──
  const teamBRes = await convApiGET(
    new Request('http://localhost:3000/api/chat/conversations?paginated=1&limit=30', {
      headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': MEMBER_TEAM_B_ID },
    })
  );
  assert.equal(teamBRes.status, 200);
  const teamBPayload = await teamBRes.json();
  const teamBIds = teamBPayload.conversations.map((c: { contact: { id: string } }) => c.contact.id);
  assert.equal(teamBIds.includes(CONTACT_TEAM_A_ONLY), false, 'Team B member must not see Team A conversation');
  assert.equal(teamBIds.includes(UNKNOWN_PHONE), true, 'Team B member sees unassigned unknown-number conversation');

  const forbiddenTeamReq = await convApiGET(
    new Request(`http://localhost:3000/api/chat/conversations?teamId=${TEAM_A_ID}`, {
      headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': MEMBER_TEAM_B_ID },
    })
  );
  assert.equal(forbiddenTeamReq.status, 403);

  const noInboxPermRes = await convApiGET(
    new Request('http://localhost:3000/api/chat/conversations', {
      headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': MEMBER_NO_INBOX_ID },
    })
  );
  assert.equal(noInboxPermRes.status, 403);

  const missingUserRes = await convApiGET(
    new Request('http://localhost:3000/api/chat/conversations', {
      headers: { 'x-tenant-id': TENANT_ID },
    })
  );
  assert.equal(missingUserRes.status, 401);
  console.log('PASS 2: Unified getUserWorkspaceAuthServer RBAC and fail-closed checks verified');

  // ── TEST 3: >1,000 raw messages (pre-migration fallback) & 400 campaign-only broadcasts do NOT drop active contacts ──
  const heavyActiveId = '00000010-0000-4000-8000-000000000010';
  const targetActiveId = '00000011-0000-4000-8000-000000000011';
  mockContacts = [
    { id: heavyActiveId, tenant_id: TENANT_ID, name: 'Heavy Chatter', phone_number: '919200000010', created_at: '2026-12-01T00:00:00Z' },
    { id: targetActiveId, tenant_id: TENANT_ID, name: 'Target Active', phone_number: '919200000011', created_at: '2026-12-01T00:00:00Z' },
  ];
  mockAssignments = [];
  mockMessages = [];

  // 1,200 recent inbound messages on Heavy Chatter (exceeds PostgREST 1,000-row single query ceiling!)
  for (let i = 0; i < 1200; i++) {
    const sec = String(i % 60).padStart(2, '0');
    const min = String(Math.floor(i / 60) % 60).padStart(2, '0');
    mockMessages.push({
      id: `heavy-${String(i).padStart(4, '0')}`,
      tenant_id: TENANT_ID,
      contact_id: heavyActiveId,
      phone_number: '919200000010',
      direction: 'inbound',
      status: 'read',
      content: `Msg ${i}`,
      campaign_id: null,
      created_at: `2026-12-25T10:${min}:${sec}Z`,
    });
  }
  // Target Active has 1 older inbound reply + 1 newer outbound campaign message (so latest is outbound!)
  mockMessages.push(
    {
      id: 'target-inbound-old',
      tenant_id: TENANT_ID,
      contact_id: targetActiveId,
      phone_number: '919200000011',
      direction: 'inbound',
      status: 'read',
      content: 'Earlier reply',
      campaign_id: null,
      created_at: '2026-12-01T08:00:00Z',
    },
    {
      id: 'target-outbound-latest',
      tenant_id: TENANT_ID,
      contact_id: targetActiveId,
      phone_number: '919200000011',
      direction: 'outbound',
      status: 'delivered',
      content: 'Followup campaign',
      campaign_id: 'camp-99',
      created_at: '2026-12-24T08:00:00Z',
    }
  );
  // Plus 400 brand-new campaign-only recipients (newer than Target Active!)
  for (let i = 0; i < 400; i++) {
    const cid = `00000100-0000-4000-8000-${String(i).padStart(12, '0')}`;
    mockContacts.push({
      id: cid,
      tenant_id: TENANT_ID,
      name: `Blast ${i}`,
      phone_number: `91930000${String(i).padStart(4, '0')}`,
      created_at: '2026-12-01T00:00:00Z',
    });
    mockMessages.push({
      id: `blast-${i}`,
      tenant_id: TENANT_ID,
      contact_id: cid,
      phone_number: `91930000${String(i).padStart(4, '0')}`,
      direction: 'outbound',
      status: 'delivered',
      content: 'Mass blast',
      campaign_id: 'camp-mass',
      created_at: '2026-12-25T23:59:59Z',
    });
  }

  // Test BOTH post-migration view path AND pre-migration fallback path!
  for (const viewMode of [true, false]) {
    activeViewEnabled = viewMode;
    const resPage = await getConversationsPageServer({ tenantId: TENANT_ID, userId: ADMIN_USER_ID, limit: 30 });
    assert.deepEqual(
      resPage.conversations.map((c) => c.contact.id),
      [heavyActiveId, targetActiveId],
      `Active contact was silently dropped when activeViewEnabled=${String(viewMode)}`
    );
  }
  console.log('PASS 3: >1,000 raw messages & 400 campaign-only broadcasts do not drop active conversations (both view & fallback paths)');

  // ── TEST 4: Deterministic composite cursor pagination across 5 EQUAL timestamps ──
  activeViewEnabled = true;
  const SAME_TS = '2026-12-25T10:00:00.000Z';
  const equalIds = [
    '00000021-0000-4000-8000-000000000001',
    '00000022-0000-4000-8000-000000000002',
    '00000023-0000-4000-8000-000000000003',
    '00000024-0000-4000-8000-000000000004',
    '00000025-0000-4000-8000-000000000005',
  ];
  mockContacts = equalIds.map((id, i) => ({
    id,
    tenant_id: TENANT_ID,
    name: `Equal ${i + 1}`,
    phone_number: `91940000000${i + 1}`,
    created_at: SAME_TS,
  }));
  mockMessages = equalIds.map((id, i) => ({
    id: `eq-msg-${i + 1}`,
    tenant_id: TENANT_ID,
    contact_id: id,
    phone_number: `91940000000${i + 1}`,
    direction: 'inbound',
    status: 'read',
    content: `Same timestamp ${i + 1}`,
    campaign_id: null,
    created_at: SAME_TS,
  }));

  const p1 = await getConversationsPageServer({ tenantId: TENANT_ID, userId: ADMIN_USER_ID, limit: 2 });
  assert.deepEqual(p1.conversations.map((c) => c.contact.id), [equalIds[4], equalIds[3]]);
  assert.equal(p1.hasMore, true);
  assert.ok(p1.nextCursor);

  const p2 = await getConversationsPageServer({ tenantId: TENANT_ID, userId: ADMIN_USER_ID, limit: 2, cursor: p1.nextCursor });
  assert.deepEqual(p2.conversations.map((c) => c.contact.id), [equalIds[2], equalIds[1]]);
  assert.equal(p2.hasMore, true);
  assert.ok(p2.nextCursor);

  const p3 = await getConversationsPageServer({ tenantId: TENANT_ID, userId: ADMIN_USER_ID, limit: 2, cursor: p2.nextCursor });
  assert.deepEqual(p3.conversations.map((c) => c.contact.id), [equalIds[0]]);
  assert.equal(p3.hasMore, false);
  assert.equal(p3.nextCursor, null);

  // Verify client pagination append + Page 1 poll merge preserves Page 2+ and inserts brand-new chat at top
  const combined = appendPaginatedConversations(
    appendPaginatedConversations(p1.conversations as unknown as ConversationLike[], p2.conversations as unknown as ConversationLike[]),
    p3.conversations as unknown as ConversationLike[]
  );
  assert.equal(combined.length, 5);

  const brandNewChat: ConversationLike = {
    contact: { id: '919555555555' },
    latestMessage: { id: 'new-1', created_at: '2026-12-25T11:00:00.000Z' },
    unreadCount: 1,
  };
  const afterPoll = mergePolledConversations(
    combined,
    [brandNewChat, p1.conversations[0] as unknown as ConversationLike],
    2
  );
  assert.equal(afterPoll[0].contact.id, '919555555555', 'Brand-new conversation must appear at top after Page 1 poll');
  assert.equal(afterPoll.length, 6, 'Already-loaded Page 2+ older conversations must be preserved');
  console.log('PASS 4: Deterministic composite cursor pagination across equal timestamps & client Page 1 poll merge verified');

  console.log('ALL P0 INBOX UNIFIED LOADING & PAGINATION TESTS PASSED');
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
