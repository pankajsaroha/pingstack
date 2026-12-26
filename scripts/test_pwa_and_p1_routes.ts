/**
 * Focused Regression Tests for Phase 3 (PWA Startup) & Phase 4 (P1 Route Performance):
 * 1. public/sw.js: caches ONLY immutable /_next/static/* assets; NEVER intercepts/caches /api/*, HTML, RSC, or cross-origin;
 *    cleans up old cache versions on activate; preserves push & notificationclick handlers.
 * 2. registerServiceWorkerPassively(): registers /sw.js without triggering Notification.requestPermission().
 * 3. getTemplatesServer(): skips redundant whatsapp_accounts DB query when preloadedWabaId is provided,
 *    preserves fallback DB lookup when omitted, and preserves WABA + onlyApproved filtering.
 * 4. Static structural checks for error boundaries, dynamic xlsx import in GroupsClient, and lazy TeamManagementSection.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

async function testServiceWorkerBehavior() {
  const swPath = path.resolve(process.cwd(), 'public/sw.js');
  const swCode = fs.readFileSync(swPath, 'utf8');

  const listeners = new Map<string, (event: unknown) => void>();
  const cacheStorage = new Map<string, Map<string, { body: string; ok: boolean; type: string; status: number; clone: () => unknown }>>();
  cacheStorage.set('pingstack-static-v0', new Map()); // legacy cache to verify cleanup

  let networkFetchCount = 0;
  let claimed = false;

  const mockSelf = {
    location: { origin: 'https://pingstack.in' },
    skipWaiting: () => Promise.resolve(),
    clients: {
      claim: async () => {
        claimed = true;
      },
      matchAll: async () => [],
      openWindow: async () => null,
    },
    registration: {
      showNotification: async () => undefined,
    },
    navigator: {},
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.set(type, fn);
    },
  };

  const mockCaches = {
    keys: async () => Array.from(cacheStorage.keys()),
    delete: async (name: string) => cacheStorage.delete(name),
    open: async (name: string) => {
      if (!cacheStorage.has(name)) cacheStorage.set(name, new Map());
      const bucket = cacheStorage.get(name)!;
      return {
        match: async (req: { url: string }) => bucket.get(req.url) ?? undefined,
        put: async (req: { url: string }, res: { body: string; ok: boolean; type: string; status: number; clone: () => unknown }) => {
          bucket.set(req.url, res);
        },
      };
    },
  };

  const mockFetch = async (req: { url: string }) => {
    networkFetchCount += 1;
    const res = {
      body: `asset:${req.url}`,
      ok: true,
      type: 'basic',
      status: 200,
      clone() {
        return { ...res };
      },
    };
    return res;
  };

  vm.runInNewContext(swCode, {
    self: mockSelf,
    caches: mockCaches,
    fetch: mockFetch,
    URL,
    console,
    Promise,
  });

  // Verify push and notificationclick listeners remain registered
  assert.ok(listeners.has('install'), 'install listener missing');
  assert.ok(listeners.has('activate'), 'activate listener missing');
  assert.ok(listeners.has('fetch'), 'fetch listener missing');
  assert.ok(listeners.has('push'), 'push listener must be preserved');
  assert.ok(listeners.has('notificationclick'), 'notificationclick listener must be preserved');

  // Verify activate deletes stale pingstack-static-v0 and claims clients
  let activateWait: Promise<unknown> | null = null;
  listeners.get('activate')!({
    waitUntil: (p: Promise<unknown>) => {
      activateWait = p;
    },
  });
  await activateWait;
  assert.equal(claimed, true, 'SW activate must call clients.claim()');
  assert.equal(cacheStorage.has('pingstack-static-v0'), false, 'Stale static cache version must be cleaned up');

  // Verify disallowed requests are NEVER intercepted by respondWith()
  const disallowedRequests = [
    { url: 'https://pingstack.in/api/chat/conversations', method: 'GET', mode: 'cors' },
    { url: 'https://pingstack.in/api/tenant/me', method: 'GET', mode: 'cors' },
    { url: 'https://pingstack.in/api/stats', method: 'GET', mode: 'cors' },
    { url: 'https://pingstack.in/dashboard', method: 'GET', mode: 'navigate' },
    { url: 'https://pingstack.in/inbox?_rsc=abc', method: 'GET', mode: 'cors' },
    { url: 'https://kiswlpudintexqbysvyc.supabase.co/rest/v1/messages', method: 'GET', mode: 'cors' },
    { url: 'https://pingstack.in/_next/static/chunks/app.js', method: 'POST', mode: 'cors' },
  ];

  for (const req of disallowedRequests) {
    let responded = false;
    listeners.get('fetch')!({
      request: req,
      respondWith: () => {
        responded = true;
      },
    });
    assert.equal(responded, false, `SW MUST NOT intercept or cache ${req.method} ${req.url} (mode=${req.mode})`);
  }

  // Verify immutable /_next/static/* GET IS cached on miss and served from cache on repeat hit
  const staticReq = { url: 'https://pingstack.in/_next/static/chunks/app-1234.js', method: 'GET', mode: 'no-cors' };
  const box1: { promise: Promise<{ body: string }> | null } = { promise: null };
  listeners.get('fetch')!({
    request: staticReq,
    respondWith: (p: Promise<{ body: string }>) => {
      box1.promise = p;
    },
  });
  assert.ok(box1.promise, 'SW must handle /_next/static/* GET');
  const firstRes = await box1.promise;
  assert.equal(firstRes.body, 'asset:https://pingstack.in/_next/static/chunks/app-1234.js');
  assert.equal(networkFetchCount, 1);

  const box2: { promise: Promise<{ body: string }> | null } = { promise: null };
  listeners.get('fetch')!({
    request: staticReq,
    respondWith: (p: Promise<{ body: string }>) => {
      box2.promise = p;
    },
  });
  assert.ok(box2.promise);
  const secondRes = await box2.promise;
  assert.equal(secondRes.body, firstRes.body);
  assert.equal(networkFetchCount, 1, 'Second request for immutable /_next/static/* must hit SW cache');
  console.log('PASS 1: Service worker caches ONLY /_next/static/*, never touches private/API/HTML, cleans old caches, and preserves Push');
}

async function testPassiveSwRegistration() {
  let permissionRequested = false;
  let registerCalls = 0;
  let existingReg: unknown = null;

  (globalThis as Record<string, unknown>).window = {};
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      serviceWorker: {
        getRegistration: async () => existingReg,
        register: async (scriptUrl: string, opts: { scope: string }) => {
          assert.equal(scriptUrl, '/sw.js');
          assert.equal(opts.scope, '/');
          registerCalls += 1;
          existingReg = { scope: '/' };
          return existingReg;
        },
      },
    },
    configurable: true,
  });
  (globalThis as Record<string, unknown>).Notification = {
    requestPermission: async () => {
      permissionRequested = true;
      return 'granted';
    },
  };

  const pushMod = (await import('../src/lib/push-client')) as unknown as {
    registerServiceWorkerPassively: () => Promise<unknown>;
    default?: { registerServiceWorkerPassively: () => Promise<unknown> };
  };
  const registerPassively = pushMod.registerServiceWorkerPassively || pushMod.default!.registerServiceWorkerPassively;

  const reg1 = await registerPassively();
  assert.ok(reg1);
  assert.equal(registerCalls, 1);
  assert.equal(permissionRequested, false, 'Passive registration must never request Notification permission');

  // Calling again reuses existing registration without re-registering
  const reg2 = await registerPassively();
  assert.equal(reg2, reg1);
  assert.equal(registerCalls, 1);

  // Restore server-side global environment before importing server DB modules
  delete (globalThis as Record<string, unknown>).window;
  delete (globalThis as Record<string, unknown>).Notification;
  console.log('PASS 2: Passive SW registration works without requesting notification permission');
}

async function testTemplatesPreloadedWabaOptimization() {
  let wabaQueryCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/rest/v1/whatsapp_accounts')) {
      wabaQueryCount += 1;
      return new Response(JSON.stringify({ business_id: 'waba-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/rest/v1/templates')) {
      return new Response(
        JSON.stringify([
          { id: 't1', name: 'welcome', status: 'APPROVED', waba_id: 'waba-1' },
          { id: 't2', name: 'pending_tpl', status: 'PENDING', waba_id: 'waba-1' },
          { id: 't3', name: 'other_waba', status: 'APPROVED', waba_id: 'waba-2' },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const tplMod = (await import('../src/lib/server/templates')) as unknown as {
    getTemplatesServer: (tenantId: string, onlyApproved?: boolean, preloadedWabaId?: string | null) => Promise<Array<{ id: string }>>;
    default?: { getTemplatesServer: (tenantId: string, onlyApproved?: boolean, preloadedWabaId?: string | null) => Promise<Array<{ id: string }>> };
  };
  const getTemplatesServer = tplMod.getTemplatesServer || tplMod.default!.getTemplatesServer;

  // With preloadedWabaId -> 0 DB queries to whatsapp_accounts!
  wabaQueryCount = 0;
  const approvedForWaba1 = await getTemplatesServer('tenant-1', true, 'waba-1');
  assert.equal(wabaQueryCount, 0, 'preloadedWabaId must skip redundant whatsapp_accounts query');
  assert.deepEqual(approvedForWaba1.map((t) => t.id), ['t1']);

  // Without preloadedWabaId (undefined) -> falls back cleanly to whatsapp_accounts lookup
  wabaQueryCount = 0;
  const allForWaba1 = await getTemplatesServer('tenant-2', false);
  assert.equal(wabaQueryCount, 1, 'Omitted preloadedWabaId must preserve whatsapp_accounts fallback');
  assert.deepEqual(allForWaba1.map((t) => t.id), ['t1', 't2']);
  console.log('PASS 3: getTemplatesServer skips redundant WABA DB lookup when preloaded and preserves fallback');
}

function testStructuralGuards() {
  assert.equal(fs.existsSync(path.resolve(process.cwd(), 'src/app/error.tsx')), true);
  assert.equal(fs.existsSync(path.resolve(process.cwd(), 'src/app/(app)/error.tsx')), true);

  const groupsSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/app/(app)/groups/_components/GroupsClient.tsx'),
    'utf8'
  );
  assert.doesNotMatch(groupsSrc, /^import\s+\*\s+as\s+XLSX\s+from\s+['"]xlsx['"]/m, 'GroupsClient must not eagerly import xlsx');
  assert.match(groupsSrc, /await\s+import\(['"]xlsx['"]\)/, 'GroupsClient must dynamically import xlsx on export');

  const settingsSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/app/(app)/settings/page.tsx'),
    'utf8'
  );
  assert.match(settingsSrc, /lazy\(\(\)\s*=>\s*import\(['"]\.\/_components\/TeamManagementSection['"]\)\)/);
  assert.match(settingsSrc, /isFeatureAllowedForPlan\(tenant\?\.plan_type,\s*['"]teams['"]\)/);
  console.log('PASS 4: Error boundaries, dynamic xlsx import, and entitlement-gated lazy TeamManagementSection verified');
}

async function main() {
  await testServiceWorkerBehavior();
  await testPassiveSwRegistration();
  await testTemplatesPreloadedWabaOptimization();
  testStructuralGuards();
  console.log('ALL PWA & P1 ROUTE REGRESSION TESTS PASSED');
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
