/** @jest-environment node */

/**
 * End-to-end login lifecycle, through the real auth router and a real HTTP
 * harness (same arrangement as auth.routes.test.js, plus a separately mounted
 * protected route so a login token has somewhere else to prove itself).
 *
 * This fills the lifecycle gaps left by auth.routes.test.js, which checks
 * endpoints in isolation ('valid credentials return a session', 'GET /me works
 * for app-session tokens', ...):
 *   password login -> appAccessToken -> /me + protected route
 *   legacy password_hash-only records (login + stripping)
 *   wrong password / unknown number / password-less account indistinguishability
 *     (identical generic 401, and the dummy-hash timing path via a bcrypt spy)
 *   inactive account 403 only after the correct password
 *   loginLimiter: 10 failures -> 429, successes do not consume the budget
 *   validate-session -> refresh-session cycle, advisory timeout, revocation
 *   logout revoking the issued token
 *   Google happy paths (existing account and brand-new user) -> token -> /me
 *     (the mockable verifyIdToken pattern from auth.routes.test.js /
 *     improve-auth-security.test.js makes both fully exercisable here)
 *
 * Isolation: loginLimiter is a module-level, IP-keyed express-rate-limit
 * instance shared by /login and /google-login, so every credential attempt
 * in this file sends a unique X-Forwarded-For (TEST-NET-2). The harness sets
 * `trust proxy` to 1, so req.ip is that header — the same pattern
 * security-ratelimits-deep.test.js uses against the real app. Without it the
 * 10-failure budget would leak between tests on the shared 127.0.0.1 bucket.
 *
 * Layering note (asserted below): an advisory session that times out while
 * the app token is still valid fails in the handler with SESSION_EXPIRED,
 * whereas a token revoked via revokeUserSessions/logout is stopped earlier,
 * by authMiddleware's session guard, with SESSION_REVOKED. Both are 401.
 */

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

jest.setTimeout(20000);

const express = require('express');
const bcrypt = require('bcrypt');
const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const sessionModule = require('../middleware/session');
const authRouter = require('../routes/auth.routes');
const { authMiddleware, roleMiddleware } = require('../middleware/auth');
const { startHarness } = require('../test-utils/route-harness');
const { USERS } = require('../test-utils/fixtures');
const { verifyAppSessionToken } = require('../utils/app-session');

const PASSWORD = 'Student@123';
const GENERIC_CREDENTIAL_FAILURE = {
  success: false,
  message: 'Invalid registration number or password'
};
const DUMMY_HASH_PATTERN = /^\$2[aby]\$12\$/;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A protected surface outside the auth router, mounted like
// session-guard.test.js mounts its probe routes: one plain authenticated
// route and one role-gated route.
const protectedRouter = express.Router();
protectedRouter.get('/protected', authMiddleware, (req, res) => {
  res.json({ success: true, data: { user: req.user } });
});
protectedRouter.get('/student-only', authMiddleware, roleMiddleware('student'), (req, res) => {
  res.json({ success: true, data: { user: req.user } });
});

describe('e2e login lifecycle', () => {
  let api;
  let ipCounter = 0;

  function uniqueIp() {
    ipCounter += 1;
    return `198.51.100.${ipCounter}`;
  }

  function fromIp(ip) {
    return { headers: { 'X-Forwarded-For': ip } };
  }

  // Low bcrypt cost for seeded hashes keeps the suite fast; the route's
  // dummy hash stays cost 12, which is exactly what the spy test asserts.
  async function seedPasswordUser(extra = {}) {
    const hash = await bcrypt.hash(PASSWORD, 4);
    firebase.__seed('users', 'STU1', { ...USERS.student, password: hash, ...extra });
    return hash;
  }

  function loginAttempt(registrationNumber, password, ip = uniqueIp()) {
    return api.post(
      '/api/auth/login',
      { registration_number: registrationNumber, password },
      fromIp(ip)
    );
  }

  function googleAttempt(idToken, ip = uniqueIp()) {
    return api.post('/api/auth/google-login', { idToken }, fromIp(ip));
  }

  async function loginOk() {
    const res = await loginAttempt('STU1', PASSWORD);
    expect(res.status).toBe(200);
    expect(res.body.data.appAccessToken).toBeTruthy();
    return res.body.data.appAccessToken;
  }

  beforeAll(() => {
    api = startHarness('/api/auth', authRouter, {
      extraRoutes: [{ path: '/t', router: protectedRouter }]
    });
  });

  afterAll(() => api.close());

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    sessionModule.sessionCache.flushAll();
    firebase.auth.verifyIdToken.mockReset();
    firebase.auth.createCustomToken.mockClear();
    firebase.auth.updateUser.mockClear();
    firebase.auth.revokeRefreshTokens.mockClear();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  describe('password login -> token -> /me + protected route', () => {
    test('a real password login token works on /me and on protected routes', async () => {
      const hash = await seedPasswordUser();

      // Control: the protected route really is protected without a token.
      expect((await api.get('/t/protected')).status).toBe(401);

      const login = await loginAttempt('STU1', PASSWORD);
      expect(login.status).toBe(200);
      expect(login.body.success).toBe(true);
      expect(login.body.message).toBe('Login successful');
      expect(login.body.data.accessToken).toBe('custom-STU1');
      expect(firebase.auth.createCustomToken).toHaveBeenCalledTimes(1);
      expect(firebase.auth.createCustomToken).toHaveBeenCalledWith('STU1', { role: 'student' });

      const token = login.body.data.appAccessToken;
      const payload = verifyAppSessionToken(token);
      expect(payload.sessionType).toBe('iter-app');
      expect(payload.user).toMatchObject({
        id: 'STU1', registration_number: 'STU1', role: 'student'
      });
      expect(login.body.data.user).toMatchObject({
        id: 'STU1', name: 'Asha Student', role: 'student'
      });
      expect(login.body.data.user.password).toBeUndefined();
      expect(login.body.data.user.password_hash).toBeUndefined();
      expect(JSON.stringify(login.body.data.user)).not.toContain(hash);
      expect(firebase.__read('users', 'STU1').last_login).toBeTruthy();

      const me = await api.get('/api/auth/me', { token });
      expect(me.status).toBe(200);
      expect(me.body.data).toMatchObject({ id: 'STU1', name: 'Asha Student' });
      expect(me.body.data.password).toBeUndefined();
      expect(me.body.data.password_hash).toBeUndefined();
      expect(JSON.stringify(me.body.data)).not.toContain(hash);

      const prot = await api.get('/t/protected', { token });
      expect(prot.status).toBe(200);
      expect(prot.body.data.user).toMatchObject({ id: 'STU1', role: 'student' });
      expect(prot.body.data.user.password).toBeUndefined();
      expect(prot.body.data.user.password_hash).toBeUndefined();

      const studentOnly = await api.get('/t/student-only', { token });
      expect(studentOnly.status).toBe(200);
      expect(studentOnly.body.data.user.id).toBe('STU1');
    });

    test('a legacy password_hash-only record can sign in and the hash is stripped everywhere', async () => {
      const hash = await bcrypt.hash('LegacyPass1', 4);
      firebase.__seed('users', 'STU1', { ...USERS.student, password_hash: hash });

      const wrong = await loginAttempt('STU1', 'nope');
      expect(wrong.status).toBe(401);
      expect(wrong.body).toEqual(GENERIC_CREDENTIAL_FAILURE);

      const login = await loginAttempt('STU1', 'LegacyPass1');
      expect(login.status).toBe(200);
      expect(login.body.data.appAccessToken).toBeTruthy();
      expect(login.body.data.user.password).toBeUndefined();
      expect(login.body.data.user.password_hash).toBeUndefined();
      expect(JSON.stringify(login.body.data.user)).not.toContain(hash);

      // Stripping is a response-side concern: the stored record is untouched.
      expect(firebase.__read('users', 'STU1').password_hash).toBe(hash);
      expect(firebase.__read('users', 'STU1').password).toBeUndefined();

      const me = await api.get('/api/auth/me', { token: login.body.data.appAccessToken });
      expect(me.status).toBe(200);
      expect(me.body.data.id).toBe('STU1');
      expect(me.body.data.password).toBeUndefined();
      expect(me.body.data.password_hash).toBeUndefined();
      expect(JSON.stringify(me.body.data)).not.toContain(hash);
    });
  });

  describe('credential failure indistinguishability', () => {
    test('wrong password, unknown number, password-less and malformed accounts share one generic 401; unknown accounts use the dummy hash', async () => {
      const hash = await seedPasswordUser();
      firebase.__seed('users', 'GOOGLE_ONLY', {
        id: 'GOOGLE_ONLY', registration_number: 'GOOGLE_ONLY', name: 'G',
        email: 'g@iter.edu', role: 'student', is_active: true
      });
      // Calls through to the real bcrypt.compare; the route module looks the
      // method up on this same object at request time.
      const compareSpy = jest.spyOn(bcrypt, 'compare');

      const wrongExisting = await loginAttempt('STU1', 'wrong-password');
      expect(wrongExisting.status).toBe(401);
      expect(wrongExisting.body).toEqual(GENERIC_CREDENTIAL_FAILURE);
      expect(compareSpy).toHaveBeenCalledTimes(1);
      expect(compareSpy.mock.calls[0]).toEqual(['wrong-password', hash]);
      compareSpy.mockClear();

      const unknown = await loginAttempt('NOSUCH1', 'wrong-password');
      expect(unknown.status).toBe(401);
      expect(unknown.body).toEqual(GENERIC_CREDENTIAL_FAILURE);
      expect(compareSpy).toHaveBeenCalledTimes(1);
      expect(compareSpy.mock.calls[0][0]).toBe('wrong-password');
      // No usable hash: the comparison ran against the cost-12 dummy hash,
      // so the response time does not reveal that the account is missing.
      expect(compareSpy.mock.calls[0][1]).toMatch(DUMMY_HASH_PATTERN);
      expect(compareSpy.mock.calls[0][1]).not.toBe(hash);
      compareSpy.mockClear();

      const passwordLess = await loginAttempt('GOOGLE_ONLY', 'anything');
      expect(passwordLess.status).toBe(401);
      expect(passwordLess.body).toEqual(GENERIC_CREDENTIAL_FAILURE);
      expect(compareSpy).toHaveBeenCalledTimes(1);
      expect(compareSpy.mock.calls[0][1]).toMatch(DUMMY_HASH_PATTERN);
      compareSpy.mockClear();

      const malformed = await loginAttempt('a/b', 'anything');
      expect(malformed.status).toBe(401);
      expect(malformed.body).toEqual(GENERIC_CREDENTIAL_FAILURE);
      expect(compareSpy).toHaveBeenCalledTimes(1);
      expect(compareSpy.mock.calls[0][1]).toMatch(DUMMY_HASH_PATTERN);
    });

    test('an inactive account is 403 only once the correct password is presented', async () => {
      await seedPasswordUser({ is_active: false });

      // A wrong guess must not learn that the account exists-but-is-inactive.
      const wrong = await loginAttempt('STU1', 'wrong-password');
      expect(wrong.status).toBe(401);
      expect(wrong.body).toEqual(GENERIC_CREDENTIAL_FAILURE);

      const correct = await loginAttempt('STU1', PASSWORD);
      expect(correct.status).toBe(403);
      expect(correct.body).toEqual({ success: false, message: 'Account is inactive.' });
      expect(correct.body.data).toBeUndefined();
    });
  });

  describe('login limiter', () => {
    test('10 failed logins from one IP are allowed, the 11th is a 429, and a fresh IP is unaffected', async () => {
      await seedPasswordUser();
      const ip = uniqueIp();
      const compareSpy = jest.spyOn(bcrypt, 'compare');

      for (let attempt = 0; attempt < 10; attempt += 1) {
        const res = await loginAttempt('STU1', 'wrong-password', ip);
        expect(res.status).toBe(401);
        expect(res.headers['ratelimit-limit']).toBe('10');
        expect(res.headers['ratelimit-remaining']).toBe(String(9 - attempt));
      }
      expect(compareSpy).toHaveBeenCalledTimes(10);

      // Even the correct password is turned away, and the handler (bcrypt
      // comparison included) is never reached for the limited request.
      const limited = await loginAttempt('STU1', PASSWORD, ip);
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({
        success: false,
        message: 'Too many login attempts. Please try again later.'
      });
      expect(limited.headers['ratelimit-limit']).toBe('10');
      expect(limited.headers['ratelimit-remaining']).toBe('0');
      expect(limited.headers['ratelimit-reset']).toBeDefined();
      expect(compareSpy).toHaveBeenCalledTimes(10);

      const fresh = await loginAttempt('STU1', PASSWORD);
      expect(fresh.status).toBe(200);
      expect(fresh.body.data.appAccessToken).toBeTruthy();
    }, 20000);

    test('successful logins do not consume the failure budget', async () => {
      await seedPasswordUser();
      const ip = uniqueIp();

      let last;
      for (let i = 0; i < 11; i += 1) {
        last = await loginAttempt('STU1', PASSWORD, ip);
        expect(last.status).toBe(200);
      }
      expect(last.headers['ratelimit-limit']).toBe('10');

      // The first failure from this IP still sees a nearly full budget:
      // the 11 successes above were skipped (skipSuccessfulRequests).
      const firstFailure = await loginAttempt('STU1', 'wrong-password', ip);
      expect(firstFailure.status).toBe(401);
      expect(firstFailure.headers['ratelimit-limit']).toBe('10');
      expect(firstFailure.headers['ratelimit-remaining']).toBe('9');
    }, 20000);
  });

  describe('validate-session -> refresh-session cycle', () => {
    test('validate-session creates the advisory session and refresh-session extends it', async () => {
      await seedPasswordUser();
      const token = await loginOk();
      const sessionId = 'e2e-session-valid';

      const before = Date.now();
      const created = await api.post(
        '/api/auth/validate-session',
        { sessionId, lastActivity: before },
        { token }
      );
      expect(created.status).toBe(200);
      expect(created.body.success).toBe(true);
      expect(created.body.data.serverLastActivity).toBeGreaterThanOrEqual(before);
      expect(created.body.data.serverLastActivity).toBeLessThanOrEqual(Date.now());
      expect(sessionModule.getSessionData('STU1', sessionId)).not.toBeNull();

      const refreshed = await api.post('/api/auth/refresh-session', { sessionId }, { token });
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.success).toBe(true);
      expect(refreshed.body.data.serverLastActivity)
        .toBeGreaterThanOrEqual(created.body.data.serverLastActivity);
      expect(refreshed.body.data.remainingTime).toBe(sessionModule.SESSION_TIMEOUT_MS);

      const validatedAgain = await api.post(
        '/api/auth/validate-session',
        { sessionId, lastActivity: Date.now() },
        { token }
      );
      expect(validatedAgain.status).toBe(200);
      expect(validatedAgain.body.data.serverLastActivity)
        .toBeGreaterThanOrEqual(refreshed.body.data.serverLastActivity);
      expect(validatedAgain.body.data.remainingTime).toBeGreaterThan(0);
      expect(validatedAgain.body.data.remainingTime)
        .toBeLessThanOrEqual(sessionModule.SESSION_TIMEOUT_MS);
    });

    test('a timed-out advisory session is 401 SESSION_EXPIRED and refresh cannot resurrect it', async () => {
      await seedPasswordUser();
      const token = await loginOk();
      const sessionId = 'e2e-session-expired';

      const created = await api.post(
        '/api/auth/validate-session',
        { sessionId, lastActivity: Date.now() },
        { token }
      );
      expect(created.status).toBe(200);

      sessionModule.updateSessionActivity(
        'STU1', sessionId, Date.now() - sessionModule.SESSION_TIMEOUT_MS - 1000
      );

      const refresh = await api.post('/api/auth/refresh-session', { sessionId }, { token });
      expect(refresh.status).toBe(401);
      expect(refresh.body).toMatchObject({
        success: false, code: 'SESSION_EXPIRED', reason: 'session_timeout'
      });
      expect(sessionModule.getSessionData('STU1', sessionId)).toBeNull();

      const validate = await api.post(
        '/api/auth/validate-session',
        { sessionId, lastActivity: Date.now() - sessionModule.SESSION_TIMEOUT_MS - 1000 },
        { token }
      );
      expect(validate.status).toBe(401);
      expect(validate.body).toMatchObject({ success: false, code: 'SESSION_EXPIRED' });

      // Only the advisory session expired; the app token itself is still live.
      expect((await api.get('/api/auth/me', { token })).status).toBe(200);
    });

    test('after revokeUserSessions the old token is 401 SESSION_REVOKED on validate and refresh', async () => {
      await seedPasswordUser();
      const token = await loginOk();
      const sessionId = 'e2e-session-revoked';

      const created = await api.post(
        '/api/auth/validate-session',
        { sessionId, lastActivity: Date.now() },
        { token }
      );
      expect(created.status).toBe(200);

      // JWT iat has one-second resolution; step past it so the revocation
      // stamp is unambiguously later than the token (as in logout-all tests).
      await wait(1100);
      await guard.revokeUserSessions('STU1');
      expect(firebase.__read('users', 'STU1').sessions_revoked_at).toBeTruthy();

      // The guard in authMiddleware stops the revoked token before the
      // session handlers run, so this surfaces as SESSION_REVOKED, not the
      // handlers' advisory SESSION_EXPIRED.
      const validate = await api.post(
        '/api/auth/validate-session',
        { sessionId, lastActivity: Date.now() },
        { token }
      );
      expect(validate.status).toBe(401);
      expect(validate.body).toMatchObject({ success: false, code: 'SESSION_REVOKED' });

      const refresh = await api.post('/api/auth/refresh-session', { sessionId }, { token });
      expect(refresh.status).toBe(401);
      expect(refresh.body).toMatchObject({ success: false, code: 'SESSION_REVOKED' });

      const me = await api.get('/api/auth/me', { token });
      expect(me.status).toBe(401);
      expect(me.body.code).toBe('SESSION_REVOKED');
    }, 15000);
  });

  describe('logout revocation', () => {
    test('POST /logout revokes the login token: /me and the protected route then return 401', async () => {
      await seedPasswordUser();
      const token = await loginOk();
      expect((await api.get('/api/auth/me', { token })).status).toBe(200);

      await wait(1100);
      const logout = await api.post('/api/auth/logout', {}, { token });
      expect(logout.status).toBe(200);
      expect(logout.body).toEqual({ success: true, message: 'Signed out' });
      expect(firebase.__read('users', 'STU1').sessions_revoked_at).toBeTruthy();

      const me = await api.get('/api/auth/me', { token });
      expect(me.status).toBe(401);
      expect(me.body.code).toBe('SESSION_REVOKED');

      const prot = await api.get('/t/protected', { token });
      expect(prot.status).toBe(401);
      expect(prot.body.code).toBe('SESSION_REVOKED');
    }, 15000);
  });

  describe('Google login happy paths', () => {
    test('an existing verified account signs in with Google and the issued token works on /me + protected', async () => {
      const hash = await seedPasswordUser({ email_verified: true });
      firebase.auth.verifyIdToken.mockResolvedValue({
        uid: 'google-existing-uid',
        email: USERS.student.email,
        name: 'Asha Student',
        email_verified: true,
        auth_time: Math.floor(Date.now() / 1000)
      });

      const res = await googleAttempt('fake-google-id-token');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.token).toBe('fake-google-id-token');
      expect(res.body.data.isNewUser).toBe(false);
      expect(res.body.data.needsPortalConnection).toBe(false);
      expect(res.body.data.user).toMatchObject({
        id: 'STU1', email: USERS.student.email, role: 'student'
      });
      expect(res.body.data.user.password).toBeUndefined();
      expect(res.body.data.user.password_hash).toBeUndefined();
      expect(JSON.stringify(res.body.data.user)).not.toContain(hash);

      const payload = verifyAppSessionToken(res.body.data.appAccessToken);
      expect(payload.authMode).toBe('google-id-token');
      expect(payload.user).toMatchObject({ id: 'STU1', role: 'student' });

      // Already-verified account: no handover, so the password credential
      // and the Firebase Auth user are left untouched.
      const stored = firebase.__read('users', 'STU1');
      expect(stored.password).toBe(hash);
      expect(stored.last_login).toBeTruthy();
      expect(firebase.auth.updateUser).not.toHaveBeenCalled();
      expect(firebase.auth.revokeRefreshTokens).not.toHaveBeenCalled();

      const me = await api.get('/api/auth/me', { token: res.body.data.appAccessToken });
      expect(me.status).toBe(200);
      expect(me.body.data).toMatchObject({ id: 'STU1', name: 'Asha Student' });

      const prot = await api.get('/t/protected', { token: res.body.data.appAccessToken });
      expect(prot.status).toBe(200);
      expect(prot.body.data.user.id).toBe('STU1');
    });

    test('a brand-new verified Google user is created and the issued token works on /me + protected', async () => {
      firebase.auth.verifyIdToken.mockResolvedValue({
        uid: 'brandnewgoogle1',
        email: 'Brand.New@Iter.edu',
        name: 'Brand New',
        picture: 'https://example.test/pic.jpg',
        email_verified: true,
        auth_time: Math.floor(Date.now() / 1000)
      });

      const res = await googleAttempt('fake-new-google-token');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.token).toBe('fake-new-google-token');
      expect(res.body.data.isNewUser).toBe(true);
      expect(res.body.data.user).toMatchObject({
        id: 'brandnewgoogle1',
        email: 'brand.new@iter.edu',
        role: 'student',
        registration_number: 'GOOGLE_BRANDNEW'
      });
      expect(res.body.data.user.password).toBeUndefined();
      expect(res.body.data.user.password_hash).toBeUndefined();

      expect(firebase.__read('users', 'brandnewgoogle1')).toMatchObject({
        email: 'brand.new@iter.edu',
        role: 'student',
        is_active: true,
        email_verified: true,
        registration_number: 'GOOGLE_BRANDNEW',
        portalConnected: true
      });

      const payload = verifyAppSessionToken(res.body.data.appAccessToken);
      expect(payload.authMode).toBe('google-id-token');
      expect(payload.user).toMatchObject({ id: 'brandnewgoogle1', role: 'student' });

      const me = await api.get('/api/auth/me', { token: res.body.data.appAccessToken });
      expect(me.status).toBe(200);
      expect(me.body.data).toMatchObject({
        id: 'brandnewgoogle1',
        email: 'brand.new@iter.edu',
        registration_number: 'GOOGLE_BRANDNEW'
      });
      expect(me.body.data.password).toBeUndefined();
      expect(me.body.data.password_hash).toBeUndefined();

      const prot = await api.get('/t/student-only', { token: res.body.data.appAccessToken });
      expect(prot.status).toBe(200);
      expect(prot.body.data.user.id).toBe('brandnewgoogle1');
    });
  });
});
