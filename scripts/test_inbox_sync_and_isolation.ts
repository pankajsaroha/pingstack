/**
 * Regression test suite for PingStack Inbox:
 * - Issue 1: Unread count synchronization (saved contacts, unknown numbers, RBAC, multi-tab)
 * - Issue 2: Conversation message isolation (rapid switching, in-flight requests, pagination, polling, realtime)
 */
import assert from 'node:assert/strict';
import {
  type MessagesState,
  isResponseCurrent,
  mergePaginatedMessages,
  mergePolledMessages,
  messageMatchesConversation,
  resolvePolledUnreadCount,
} from '../src/app/(app)/inbox/_hooks/inbox-state-helpers';

const UNKNOWN_PHONE = '919876543210';
const PANKAJ_UUID = '11111111-1111-4111-8111-111111111111';
const PANKAJ_PHONE = '919111122222';
const OTHER_UUID = '22222222-2222-4222-8222-222222222222';
const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MEMBER_USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TEAM_A_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const TEAM_B_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

async function testConversationSwitchingAndIsolation() {
  // Sequence A & B: Rapid Unknown -> Pankaj -> Unknown -> Pankaj with stale in-flight responses
  let currentSeq = 1;
  let activeContactId: string | null = UNKNOWN_PHONE;

  // Unknown fetch starts at seq 1
  const unknownReqSeq = currentSeq;

  // User switches to Pankaj before Unknown resolves
  currentSeq += 1;
  activeContactId = PANKAJ_UUID;
  const pankajReqSeq = currentSeq;

  // Unknown's stale response arrives -> MUST be discarded
  assert.equal(isResponseCurrent(unknownReqSeq, currentSeq, UNKNOWN_PHONE, activeContactId), false);
  assert.equal(isResponseCurrent(pankajReqSeq, currentSeq, PANKAJ_UUID, activeContactId), true);

  // Rapid switch back Unknown -> Pankaj invalidates earlier Pankaj request too
  currentSeq += 1;
  activeContactId = UNKNOWN_PHONE;
  currentSeq += 1;
  activeContactId = PANKAJ_UUID;
  assert.equal(isResponseCurrent(pankajReqSeq, currentSeq, PANKAJ_UUID, activeContactId), false);

  // Sequence C: Pagination response from previous conversation cannot contaminate active conversation
  const pankajState: MessagesState = {
    contactId: PANKAJ_UUID,
    items: [
      { id: 'p-2', contact_id: PANKAJ_UUID, phone_number: PANKAJ_PHONE, created_at: '2026-12-25T10:02:00Z' },
    ],
  };
  const afterStalePagination = mergePaginatedMessages(pankajState, UNKNOWN_PHONE, [
    { id: 'u-1', contact_id: null, phone_number: UNKNOWN_PHONE, created_at: '2026-12-25T10:00:00Z' },
  ]);
  assert.equal(afterStalePagination.contactId, PANKAJ_UUID);
  assert.deepEqual(afterStalePagination.items.map((m) => m.id), ['p-2']);

  // Valid pagination for Pankaj prepends and deduplicates
  const afterValidPagination = mergePaginatedMessages(pankajState, PANKAJ_UUID, [
    { id: 'p-1', contact_id: PANKAJ_UUID, phone_number: PANKAJ_PHONE, created_at: '2026-12-25T10:01:00Z' },
    { id: 'p-2', contact_id: PANKAJ_UUID, phone_number: PANKAJ_PHONE, created_at: '2026-12-25T10:02:00Z' },
  ]);
  assert.deepEqual(afterValidPagination.items.map((m) => m.id), ['p-1', 'p-2']);

  // Polling merge: stale poll for Unknown cannot overwrite Pankaj, and valid poll preserves older paginated messages
  const afterStalePoll = mergePolledMessages(afterValidPagination, UNKNOWN_PHONE, [
    { id: 'u-99', contact_id: null, phone_number: UNKNOWN_PHONE, created_at: '2026-12-25T10:05:00Z' },
  ]);
  assert.deepEqual(afterStalePoll.items.map((m) => m.id), ['p-1', 'p-2']);

  const afterValidPoll = mergePolledMessages(afterValidPagination, PANKAJ_UUID, [
    { id: 'p-2', contact_id: PANKAJ_UUID, phone_number: PANKAJ_PHONE, status: 'read', created_at: '2026-12-25T10:02:00Z' },
    { id: 'p-3', contact_id: PANKAJ_UUID, phone_number: PANKAJ_PHONE, status: 'sent', created_at: '2026-12-25T10:03:00Z' },
  ]);
  assert.deepEqual(afterValidPoll.items.map((m) => m.id), ['p-1', 'p-2', 'p-3']);
  assert.equal(afterValidPoll.items[1].status, 'read');

  // Sequence D: Realtime message from previous conversation after switching must NOT match active conversation
  assert.equal(
    messageMatchesConversation({ contact_id: null, phone_number: UNKNOWN_PHONE }, PANKAJ_UUID, PANKAJ_PHONE),
    false,
    'Unknown-number realtime message must not contaminate Pankaj thread'
  );
  assert.equal(
    messageMatchesConversation({ contact_id: PANKAJ_UUID, phone_number: PANKAJ_PHONE }, UNKNOWN_PHONE, UNKNOWN_PHONE),
    false,
    'Pankaj realtime message must not contaminate unknown-number thread'
  );
  assert.equal(
    messageMatchesConversation({ contact_id: null, phone_number: `+${PANKAJ_PHONE}` }, PANKAJ_UUID, PANKAJ_PHONE),
    true,
    'Unlinked message with Pankaj phone must match Pankaj conversation'
  );
  assert.equal(
    messageMatchesConversation({ contact_id: OTHER_UUID, phone_number: PANKAJ_PHONE }, PANKAJ_UUID, PANKAJ_PHONE),
    false,
    'Message explicitly belonging to another contact_id must not match Pankaj'
  );
  assert.equal(
    messageMatchesConversation({ contact_id: null, phone_number: `+${UNKNOWN_PHONE}` }, UNKNOWN_PHONE, UNKNOWN_PHONE),
    true,
    'Unknown-number message with + prefix must match unknown-number conversation'
  );

  // Polling unread reconciliation: poll started before confirmed mark-as-read must not resurrect unreadCount
  const confirmedMap = new Map<string, number>([[UNKNOWN_PHONE, 2000]]);
  assert.equal(resolvePolledUnreadCount(UNKNOWN_PHONE, 3, 1500, confirmedMap, new Set()), 0);
  // Newer poll started AFTER confirmed read returns authoritative server count (e.g. if new unread arrived)
  assert.equal(resolvePolledUnreadCount(UNKNOWN_PHONE, 1, 2500, confirmedMap, new Set()), 1);
  // While markAsRead is in-flight, keep 0 until confirmed/resolved
  assert.equal(resolvePolledUnreadCount(UNKNOWN_PHONE, 2, 3000, confirmedMap, new Set([UNKNOWN_PHONE])), 0);

  console.log('PASS 1: Conversation switching, pagination, polling, realtime, and unread reconciliation guards');
}

async function testReadAndUnreadApis() {
  const seenRequests: Array<{ method: string; url: string }> = [];
  let currentUserRole: 'admin' | 'member' = 'admin';
  let userTeamIds: string[] = [];
  let pankajAssignedTeam: string | null = null;
  const unreadDbRows: Array<{ id: string; contact_id: string | null; phone_number: string; status: string }> = [
    { id: 'm1', contact_id: null, phone_number: UNKNOWN_PHONE, status: 'received' },
    { id: 'm2', contact_id: PANKAJ_UUID, phone_number: PANKAJ_PHONE, status: 'received' },
    { id: 'm3', contact_id: null, phone_number: `+${PANKAJ_PHONE}`, status: 'received' },
  ];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    seenRequests.push({ method, url });

    // Users table lookup (for RBAC in getUserWorkspaceAuthServer)
    if (url.includes('/rest/v1/users')) {
      return new Response(
        JSON.stringify({
          id: currentUserRole === 'admin' ? ADMIN_USER_ID : MEMBER_USER_ID,
          email: currentUserRole === 'admin' ? 'admin@acme.test' : 'member@acme.test',
          tenant_id: TENANT_ID,
          workspace_role: currentUserRole,
          role: 'user',
          permissions: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/rest/v1/team_members')) {
      return new Response(
        JSON.stringify(userTeamIds.map((tid) => ({ team_id: tid }))),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/rest/v1/conversation_assignments')) {
      const rows = pankajAssignedTeam
        ? [{ id: 'a1', tenant_id: TENANT_ID, contact_id: PANKAJ_UUID, team_id: pankajAssignedTeam, assigned_user_id: null, status: 'open' }]
        : [];
      const isSingle = url.includes(`contact_id=eq.${PANKAJ_UUID}`);
      return new Response(JSON.stringify(isSingle ? (rows[0] || null) : rows), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/contacts')) {
      if (url.includes(PANKAJ_UUID) || url.includes(PANKAJ_PHONE)) {
        const isSingle = init?.headers && String((init.headers as Record<string, string>).Accept || '').includes('vnd.pgrst.object');
        const pankaj = { id: PANKAJ_UUID, phone_number: PANKAJ_PHONE };
        return new Response(JSON.stringify(isSingle ? pankaj : [pankaj]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const isSingle = init?.headers && String((init.headers as Record<string, string>).Accept || '').includes('vnd.pgrst.object');
      return new Response(JSON.stringify(isSingle ? null : []), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/messages')) {
      // Guard: Verify PostgreSQL UUID safety — NEVER allow non-UUID phone in contact_id.eq.
      const decoded = decodeURIComponent(url);
      assert.equal(
        decoded.includes(`contact_id.eq.${UNKNOWN_PHONE}`),
        false,
        `Invalid UUID filter passed to messages.contact_id: ${decoded}`
      );

      if (method === 'PATCH') {
        const matched: typeof unreadDbRows = [];
        for (const row of unreadDbRows) {
          if (row.status !== 'received') continue;
          const byId = row.contact_id && decoded.includes(`contact_id.eq.${row.contact_id}`);
          const byPhone = decoded.includes(`phone_number.eq.${row.phone_number}`);
          if (byId || byPhone) {
            row.status = 'read';
            matched.push(row);
          }
        }
        return new Response(JSON.stringify(matched.map((r) => ({ id: r.id }))), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      // GET unread messages
      const unread = unreadDbRows
        .filter((r) => r.status === 'received')
        .map((r) => ({ contact_id: r.contact_id, phone_number: r.phone_number }));
      return new Response(JSON.stringify(unread), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  type ReadPostHandler = (req: Request, ctx: { params: Promise<{ contactId: string }> }) => Promise<Response>;
  type UnreadGetHandler = (req: Request) => Promise<Response>;

  const readMod = (await import('../src/app/api/chat/[contactId]/read/route')) as unknown as {
    POST?: ReadPostHandler;
    default?: { POST?: ReadPostHandler };
  };
  const readPOST = (readMod.POST || readMod.default?.POST)!;

  const unreadMod = (await import('../src/app/api/chat/unread-count/route')) as unknown as {
    GET?: UnreadGetHandler;
    default?: { GET?: UnreadGetHandler };
  };
  const unreadGET = (unreadMod.GET || unreadMod.default?.GET)!;

  // Sequence E (before reading): Admin sees 2 distinct unread conversations (Unknown + Pankaj)
  let res = await unreadGET(
    new Request('http://localhost:3000/api/chat/unread-count', {
      headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': ADMIN_USER_ID },
    })
  );
  let body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.count, 2);
  assert.ok(body.contactIds.includes(UNKNOWN_PHONE));
  assert.ok(body.contactIds.includes(PANKAJ_UUID));
  console.log('PASS 2: /api/chat/unread-count accurately counts both saved contact and unknown-number conversations');

  // Mark unknown-number conversation as read -> MUST NOT pass phone to contact_id.eq. (no 22P02 UUID error!)
  res = await readPOST(
    new Request(`http://localhost:3000/api/chat/${UNKNOWN_PHONE}/read`, {
      method: 'POST',
      headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': ADMIN_USER_ID },
    }),
    { params: Promise.resolve({ contactId: UNKNOWN_PHONE }) }
  );
  body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.updatedCount, 1);
  assert.equal(body.phoneKey, UNKNOWN_PHONE);

  // Verify unread count dropped from 2 to 1
  res = await unreadGET(
    new Request('http://localhost:3000/api/chat/unread-count', {
      headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': ADMIN_USER_ID },
    })
  );
  body = await res.json();
  assert.equal(body.count, 1);
  assert.deepEqual(body.contactIds, [PANKAJ_UUID]);
  console.log('PASS 3: POST /api/chat/[unknownPhone]/read clears unknown-number unread without UUID 22P02 error');

  // Sequence G: Team Member outside Team A cannot mark Pankaj's Team-A conversation read (403) and does not see it in unread count
  currentUserRole = 'member';
  userTeamIds = [TEAM_B_ID];
  pankajAssignedTeam = TEAM_A_ID;

  res = await unreadGET(
    new Request('http://localhost:3000/api/chat/unread-count', {
      headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': MEMBER_USER_ID },
    })
  );
  body = await res.json();
  assert.equal(body.count, 0, 'Unauthorized Team Member must not see Team A unread conversation');

  res = await readPOST(
    new Request(`http://localhost:3000/api/chat/${PANKAJ_UUID}/read`, {
      method: 'POST',
      headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': MEMBER_USER_ID },
    }),
    { params: Promise.resolve({ contactId: PANKAJ_UUID }) }
  );
  assert.equal(res.status, 403, 'Unauthorized Team Member must receive 403 on mark-as-read');
  console.log('PASS 4: Team Member RBAC strictly enforced on both /unread-count and /read');

  // Admin marks Pankaj read -> clears BOTH linked (m2) AND unlinked phone_number (m3) inbound messages!
  currentUserRole = 'admin';
  res = await readPOST(
    new Request(`http://localhost:3000/api/chat/${PANKAJ_UUID}/read`, {
      method: 'POST',
      headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': ADMIN_USER_ID },
    }),
    { params: Promise.resolve({ contactId: PANKAJ_UUID }) }
  );
  body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.updatedCount, 2, 'Both linked and unlinked inbound messages for Pankaj must be marked read');

  res = await unreadGET(
    new Request('http://localhost:3000/api/chat/unread-count', {
      headers: { 'x-tenant-id': TENANT_ID, 'x-user-id': ADMIN_USER_ID },
    })
  );
  body = await res.json();
  assert.equal(body.count, 0);
  assert.deepEqual(body.contactIds, []);
  console.log('PASS 5: POST /api/chat/[uuid]/read clears both linked & unlinked messages -> total unread count = 0');
}

async function main() {
  await testConversationSwitchingAndIsolation();
  await testReadAndUnreadApis();
  console.log('ALL INBOX REGRESSION TESTS PASSED');
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
