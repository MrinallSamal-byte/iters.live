/** @jest-environment node */

/**
 * Sensitive-path rate limiters mounted in server/index.js (after the
 * 600/15-min global limiter, before the routers):
 *
 *   PUT  /api/users/password                     10 fails / 15 min
 *   PUT  /api/users/me, /api/users/profile       60 / 15 min
 *   POST bulk import endpoints, GET /api/bulk/export 30 / 15 min
 *   POST file|notes|admitcard|marks uploads      60 / 15 min (shared)
 *   POST /api/payments                           30 / 15 min
 *   POST /api/admin/users                        60 / 15 min
 *   POST|PUT|DELETE announcements (web+mobile)   60 / 15 min (shared)
 *   POST /api/calendar.ics/subscription/reset    10 / 15 min
 *   POST /api/portal/backup|load-backup, GET recover 30 / 15 min
 *   POST /api/forum/questions[/:id/answers]      60 / 15 min
 *
 * Boots the REAL app (VERCEL=1, ephemeral port) like csp-collector-improve:
 * these limiters only exist, and only have this ordering, in index.js.
 * Requests are unauthenticated (401 from the routers, after the limiter
 * has counted them) except the password test, which uses synthetic
 * app-session tokens so rateLimitKey buckets per user. Bucket isolation
 * comes from a unique X-Forwarded-For per scenario (trust proxy = 1 by
 * default) and unique synthetic users; no DB is touched on the 401 path.
 */

process.env.VERCEL = '1';
delete process.env.TRUST_PROXY;

jest.setTimeout(120000);

const http = require('http');
const { createAppSessionToken } = require('../utils/app-session');

let server = null;
let port = null;
let ipCounter = 0;

function uniqueIp() {
  ipCounter += 1;
  return `203.0.113.${ipCounter}`;
}

function tokenForId(id) {
  return createAppSessionToken({
    id, registration_number: id, name: 'Rate Limit Probe', email: `${id}@example.test`, role: 'student'
  });
}

function request({ method = 'GET', path, token, ip, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {};
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (token) headers.Authorization = `Bearer ${token}`;
    if (ip) headers['X-Forwarded-For'] = ip;
    const req = http.request(
      { host: '127.0.0.1', port, method, path, agent: false, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch (_) { json = null; }
          resolve({ status: res.statusCode, headers: res.headers, body: json, text });
        });
      }
    );
    req.setTimeout(10000, () => req.destroy(new Error(`request to ${path} timed out`)));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/**
 * Fire `max` unauthenticated requests from one IP, asserting none is a
 * sensitive-limit 429 and the standard RateLimit headers carry `max`,
 * then assert the next request is the JSON 429 with remaining 0.
 */
async function exhaustUnauthenticated({ method, path, max, ip, expectedMessage }) {
  let last;
  for (let i = 0; i < max; i += 1) {
    last = await request({ method, path, ip, body: {} });
    expect(last.status).not.toBe(429);
  }
  expect(last.headers['ratelimit-limit']).toBe(String(max));

  const limited = await request({ method, path, ip, body: {} });
  expect(limited.status).toBe(429);
  expect(limited.body).toEqual({ success: false, message: expectedMessage });
  expect(limited.headers['ratelimit-limit']).toBe(String(max));
  expect(limited.headers['ratelimit-remaining']).toBe('0');
  expect(limited.headers['ratelimit-reset']).toBeDefined();
  return limited;
}

describe('index.js sensitive-path rate limiters (real app, VERCEL=1)', () => {
  beforeAll(async () => {
    const realSetInterval = global.setInterval;
    global.setInterval = (...args) => {
      const timer = realSetInterval(...args);
      if (timer && typeof timer.unref === 'function') timer.unref();
      return timer;
    };
    let app;
    try {
      ({ app } = require('../index.js'));
    } finally {
      global.setInterval = realSetInterval;
    }
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    expect(port).toBeGreaterThan(0);
  }, 60000);

  afterAll(async () => {
    if (server) {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
      server = null;
    }
  });

  test('password change: 10 failures per user, then JSON 429; another user unaffected', async () => {
    const userA = tokenForId('SECPWUSERA');
    // newPassword too short -> handler 400s before any DB access; the
    // failure still counts against the (skipSuccessfulRequests) limiter.
    const attempt = (token) => request({
      method: 'PUT',
      path: '/api/users/password',
      token,
      body: { currentPassword: 'wrong-guess', newPassword: 'short' }
    });

    let last;
    for (let i = 0; i < 10; i += 1) {
      last = await attempt(userA);
      expect(last.status).toBe(400);
    }
    expect(last.headers['ratelimit-limit']).toBe('10');
    expect(last.headers['ratelimit-remaining']).toBe('0');

    const limited = await attempt(userA);
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({
      success: false,
      message: 'Too many password change attempts. Please try again later.'
    });
    expect(limited.headers['ratelimit-limit']).toBe('10');
    expect(limited.headers['ratelimit-remaining']).toBe('0');

    // Per-user keying: a different app-session user on the same IP starts
    // with a full budget (remaining 9 after their first failure).
    const other = await attempt(tokenForId('SECPWUSERB'));
    expect(other.status).toBe(400);
    expect(other.headers['ratelimit-limit']).toBe('10');
    expect(other.headers['ratelimit-remaining']).toBe('9');
  });

  test('bulk imports/export: 30 per 15 min per IP', async () => {
    await exhaustUnauthenticated({
      method: 'POST',
      path: '/api/bulk/users/import',
      max: 30,
      ip: uniqueIp(),
      expectedMessage: 'Too many bulk import/export attempts. Please wait before trying again.'
    });
  });

  test('uploads: one shared 60 budget across file surfaces', async () => {
    const ip = uniqueIp();
    await exhaustUnauthenticated({
      method: 'POST',
      path: '/api/files/upload',
      max: 60,
      ip,
      expectedMessage: 'Too many upload attempts. Please try again later.'
    });
    // Same limiter instance backs /api/notes/upload: already exhausted.
    const notes = await request({ method: 'POST', path: '/api/notes/upload', ip, body: {} });
    expect(notes.status).toBe(429);
    expect(notes.headers['ratelimit-limit']).toBe('60');
  });

  test('payments create: 30 per 15 min; GET /api/payments is not throttled by it', async () => {
    const ip = uniqueIp();
    await exhaustUnauthenticated({
      method: 'POST',
      path: '/api/payments',
      max: 30,
      ip,
      expectedMessage: 'Too many payment attempts. Please try again later.'
    });
    const read = await request({ method: 'GET', path: '/api/payments', ip });
    expect(read.status).not.toBe(429);
    expect(read.headers['ratelimit-limit']).not.toBe('30');
  });

  test('admin account creation: 60 per 15 min per IP', async () => {
    await exhaustUnauthenticated({
      method: 'POST',
      path: '/api/admin/users',
      max: 60,
      ip: uniqueIp(),
      expectedMessage: 'Too many account creation attempts. Please try again later.'
    });
  });

  test('announcements: shared budget across web-admin and mobile-admin POSTs', async () => {
    const ip = uniqueIp();
    await exhaustUnauthenticated({
      method: 'POST',
      path: '/api/admin/announcements',
      max: 60,
      ip,
      expectedMessage: 'Too many announcement attempts. Please try again later.'
    });
    const mobile = await request({ method: 'POST', path: '/api/mobile/admin/announcements', ip, body: {} });
    expect(mobile.status).toBe(429);
    expect(mobile.headers['ratelimit-limit']).toBe('60');
  });

  test('calendar subscription reset: 10 per 15 min; plain subscription is not throttled by it', async () => {
    const ip = uniqueIp();
    await exhaustUnauthenticated({
      method: 'POST',
      path: '/api/calendar.ics/subscription/reset',
      max: 10,
      ip,
      expectedMessage: 'Too many calendar link reset attempts. Please try again later.'
    });
    const plain = await request({ method: 'POST', path: '/api/calendar.ics/subscription', ip, body: {} });
    expect(plain.status).not.toBe(429);
  });

  test('portal backup/recover: 30 per 15 min; sync keeps its own per-route limiter', async () => {
    const ip = uniqueIp();
    await exhaustUnauthenticated({
      method: 'POST',
      path: '/api/portal/backup',
      max: 30,
      ip,
      expectedMessage: 'Too many portal backup attempts. Please wait before trying again.'
    });
    // /sync is skipped by the aux limiter and the request dies at auth
    // (401), never reaching the aux budget's 429.
    const sync = await request({ method: 'POST', path: '/api/portal/sync', ip, body: {} });
    expect(sync.status).toBe(401);
  });

  test('forum question creation: 60 per 15 min per IP', async () => {
    await exhaustUnauthenticated({
      method: 'POST',
      path: '/api/forum/questions',
      max: 60,
      ip: uniqueIp(),
      expectedMessage: 'Too many forum post attempts. Please try again later.'
    });
  });

  test('global skip covers only the probe routes, not /api/health subroutes', async () => {
    const probe = await request({ method: 'GET', path: '/api/health', ip: uniqueIp() });
    expect(probe.headers['ratelimit-limit']).toBeUndefined();

    // Authenticated subroute: unauthenticated here, so 401 — but the global
    // limiter must now count it (previously the '/health/' prefix skip at
    // the '/api/' mount exempted every subroute).
    const detailed = await request({ method: 'GET', path: '/api/health/detailed', ip: uniqueIp() });
    expect(detailed.status).toBe(401);
    // Global limit value is env-driven (RATE_LIMIT_MAX_REQUESTS), so assert
    // presence rather than a specific number.
    expect(detailed.headers['ratelimit-limit']).toBeDefined();
  });

  test('profile update: 60 shared across /users/me and /users/profile', async () => {
    const ip = uniqueIp();
    await exhaustUnauthenticated({
      method: 'PUT',
      path: '/api/users/me',
      max: 60,
      ip,
      expectedMessage: 'Too many profile update attempts. Please try again later.'
    });
    const other = await request({ method: 'PUT', path: '/api/users/profile', ip, body: {} });
    expect(other.status).toBe(429);
    expect(other.headers['ratelimit-limit']).toBe('60');
  });
});
