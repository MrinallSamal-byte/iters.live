/** @jest-environment node */

/**
 * Portal sync/fetch per-user rate limiters (portal.routes.js).
 *
 * portalSyncLimiter:  10 per 15 min, keyed by rateLimitKey (verified
 *                     app-session user -> `user:<id>`, otherwise IP).
 * portalFetchLimiter: 30 per 15 min, same keying.
 *
 * Both limiters are mounted AFTER authMiddleware, so an unauthenticated
 * request must get 401 without reaching the handler and without consuming
 * any budget. The real portal controller is stubbed (it would drive the
 * scraper / SOA services) so these tests exercise only auth + limiter
 * ordering and bucketing, over the loopback route harness.
 *
 * The limiter state lives in the router module, so each test reloads the
 * modules (jest.resetModules, as in ai-context-improve) to start from a
 * fresh bucket instead of leaking counts between tests.
 */

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

jest.mock('../controllers/portal.controller', () => {
  const ok = (handler) => jest.fn((req, res) => res.status(200).json({
    success: true,
    status: 'SUCCESS',
    handler,
    userId: (req.user && req.user.id) || null
  }));
  return {
    portalLogin: ok('portalLogin'),
    getDemoData: ok('getDemoData'),
    syncPortalData: ok('syncPortalData'),
    fetchPortalData: ok('fetchPortalData'),
    saveBackup: ok('saveBackup'),
    recoverPortalData: ok('recoverPortalData'),
    loadBackupData: ok('loadBackupData'),
    getPortalStatus: ok('getPortalStatus'),
    getPortalData: ok('getPortalData'),
    disconnectPortal: ok('disconnectPortal')
  };
});

function setupRouteHarness() {
  jest.resetModules();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});

  const firebase = require('../database/firebase');
  const controller = require('../controllers/portal.controller');
  const router = require('../routes/portal.routes');
  const { startHarness } = require('../test-utils/route-harness');
  const { tokenFor, USERS } = require('../test-utils/fixtures');

  firebase.__reset();
  // The session guard reads the live user record, so seed both students.
  firebase.__seed('users', USERS.student.id, USERS.student);
  firebase.__seed('users', USERS.student2.id, USERS.student2);

  const api = startHarness('/api/portal', router);
  return { api, firebase, controller, tokenFor, USERS };
}

const sync = (api, token) => api.post('/api/portal/sync', {}, token ? { token } : {});
const fetchPortal = (api, token) => api.post('/api/portal/fetch', {}, token ? { token } : {});

async function exhaustSync(api, token, times = 10) {
  let last;
  for (let i = 0; i < times; i += 1) {
    last = await sync(api, token);
    expect(last.status).toBe(200);
  }
  return last;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('portal limiters: unauthenticated requests', () => {
  test('no token -> 401 on sync and fetch, handler never reached, no budget consumed', async () => {
    const { api, controller, tokenFor, USERS } = setupRouteHarness();
    try {
      // More unauthenticated sync hits than the authenticated budget (10):
      // if any of them consumed budget, the authenticated call below would
      // already be limited.
      for (let i = 0; i < 12; i += 1) {
        const res = await sync(api);
        expect(res.status).toBe(401);
        expect(res.body.success).toBe(false);
        // Limiter sits behind auth, so it never ran for this request.
        expect(res.headers['ratelimit-limit']).toBeUndefined();
      }
      for (let i = 0; i < 2; i += 1) {
        const res = await fetchPortal(api);
        expect(res.status).toBe(401);
        expect(res.headers['ratelimit-limit']).toBeUndefined();
      }
      expect(controller.syncPortalData).not.toHaveBeenCalled();
      expect(controller.fetchPortalData).not.toHaveBeenCalled();

      const token = tokenFor(USERS.student);
      const authedSync = await sync(api, token);
      expect(authedSync.status).toBe(200);
      expect(authedSync.headers['ratelimit-limit']).toBe('10');
      expect(authedSync.headers['ratelimit-remaining']).toBe('9');
      const authedFetch = await fetchPortal(api, token);
      expect(authedFetch.status).toBe(200);
      expect(authedFetch.headers['ratelimit-limit']).toBe('30');
      expect(controller.syncPortalData).toHaveBeenCalledTimes(1);
      expect(controller.fetchPortalData).toHaveBeenCalledTimes(1);
    } finally {
      await api.close();
    }
  });

  test('invalid bearer token -> 401 and handler never reached (sync and fetch)', async () => {
    const { api, controller } = setupRouteHarness();
    try {
      const badSync = await sync(api, 'not-a-real-token');
      expect(badSync.status).toBe(401);
      const badFetch = await fetchPortal(api, 'not-a-real-token');
      expect(badFetch.status).toBe(401);
      expect(controller.syncPortalData).not.toHaveBeenCalled();
      expect(controller.fetchPortalData).not.toHaveBeenCalled();
    } finally {
      await api.close();
    }
  });
});

describe('portal sync limiter (10 / 15 min / user)', () => {
  test('app-session user: 10 syncs OK, 11th is 429 RATE_LIMITED and handler stops', async () => {
    const { api, controller, tokenFor, USERS } = setupRouteHarness();
    try {
      const token = tokenFor(USERS.student);

      const first = await sync(api, token);
      expect(first.status).toBe(200);
      expect(first.headers['ratelimit-limit']).toBe('10');
      expect(first.headers['ratelimit-remaining']).toBe('9');

      let last = first;
      for (let i = 0; i < 9; i += 1) {
        last = await sync(api, token);
        expect(last.status).toBe(200);
      }
      expect(last.headers['ratelimit-remaining']).toBe('0');
      expect(controller.syncPortalData).toHaveBeenCalledTimes(10);

      const limited = await sync(api, token);
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({
        success: false,
        status: 'RATE_LIMITED',
        message: 'Too many portal sync attempts. Please wait before trying again.'
      });
      expect(limited.headers['ratelimit-limit']).toBe('10');
      expect(limited.headers['ratelimit-remaining']).toBe('0');
      expect(controller.syncPortalData).toHaveBeenCalledTimes(10);

      // Still limited on a further attempt; handler still not reached.
      const limitedAgain = await sync(api, token);
      expect(limitedAgain.status).toBe(429);
      expect(controller.syncPortalData).toHaveBeenCalledTimes(10);
    } finally {
      await api.close();
    }
  });

  test('different user on the same IP has an independent sync bucket', async () => {
    const { api, controller, tokenFor, USERS } = setupRouteHarness();
    try {
      // Every harness request originates from 127.0.0.1, so an IP-keyed
      // bucket would be shared; per-user keying must keep them apart.
      const student1 = tokenFor(USERS.student);
      const student2 = tokenFor(USERS.student2);

      await exhaustSync(api, student1);
      expect(controller.syncPortalData).toHaveBeenCalledTimes(10);
      expect((await sync(api, student1)).status).toBe(429);

      const other = await sync(api, student2);
      expect(other.status).toBe(200);
      expect(other.body.handler).toBe('syncPortalData');
      expect(other.body.userId).toBe(USERS.student2.id);
      expect(other.headers['ratelimit-limit']).toBe('10');
      expect(other.headers['ratelimit-remaining']).toBe('9');
      expect(controller.syncPortalData).toHaveBeenCalledTimes(11);

      // Student 1 remains limited afterwards; student 2's calls did not
      // refill or share the exhausted bucket.
      expect((await sync(api, student1)).status).toBe(429);
      expect(controller.syncPortalData).toHaveBeenCalledTimes(11);
    } finally {
      await api.close();
    }
  });
});

describe('portal fetch limiter (30 / 15 min / user)', () => {
  test('fetch budget is independent from sync: exhaust sync, fetch still OK with limit 30', async () => {
    const { api, controller, tokenFor, USERS } = setupRouteHarness();
    try {
      const token = tokenFor(USERS.student);

      await exhaustSync(api, token);
      expect((await sync(api, token)).status).toBe(429);
      expect(controller.syncPortalData).toHaveBeenCalledTimes(10);

      const fetched = await fetchPortal(api, token);
      expect(fetched.status).toBe(200);
      expect(fetched.body.handler).toBe('fetchPortalData');
      expect(fetched.headers['ratelimit-limit']).toBe('30');
      expect(fetched.headers['ratelimit-remaining']).toBe('29');
      expect(controller.fetchPortalData).toHaveBeenCalledTimes(1);
    } finally {
      await api.close();
    }
  });

  test('30 fetches OK, 31st is 429 RATE_LIMITED, and sync budget is untouched', async () => {
    const { api, controller, tokenFor, USERS } = setupRouteHarness();
    try {
      const token = tokenFor(USERS.student);

      let last;
      for (let i = 0; i < 30; i += 1) {
        last = await fetchPortal(api, token);
        expect(last.status).toBe(200);
      }
      expect(last.headers['ratelimit-limit']).toBe('30');
      expect(last.headers['ratelimit-remaining']).toBe('0');
      expect(controller.fetchPortalData).toHaveBeenCalledTimes(30);

      const limited = await fetchPortal(api, token);
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({
        success: false,
        status: 'RATE_LIMITED',
        message: 'Too many portal fetch attempts. Please wait before trying again.'
      });
      expect(controller.fetchPortalData).toHaveBeenCalledTimes(30);

      // Reverse independence: the exhausted fetch bucket does not block sync.
      const synced = await sync(api, token);
      expect(synced.status).toBe(200);
      expect(synced.headers['ratelimit-limit']).toBe('10');
      expect(synced.headers['ratelimit-remaining']).toBe('9');
      expect(controller.syncPortalData).toHaveBeenCalledTimes(1);
    } finally {
      await api.close();
    }
  });
});
