/** @jest-environment node */

// Phase 2 auth/security regressions. Each test fails on the pre-fix code:
//  1. optionalAuth attached users whose Firebase session had been revoked
//     (and lacked authMiddleware's verified-email fallback).
//  2. POST /refresh-session blindly created/extended advisory sessions.
//  3. GET /me returned an inactive account reached via the email fallback.
//  4. Password login ignored legacy `password_hash` records.
//  5. The session guard kept stale token claims for fields an admin cleared
//     to null, and revoking a missing user created a stub user document.
//  6. index.js honoured a '*' CORS whitelist entry (with credentials) in
//     production, contrary to SECURITY.md.
//  7. (deep pass) App-session verification accepted HS384, non-expiring and
//     foreign-sessionType tokens signed with the shared secret, and a weak /
//     placeholder JWT_SECRET booted in production.
//  8. (deep pass) The session guard let demoMode tokens bypass revocation in
//     production, kept stale privileged claims when the live role was
//     null/missing/invalid or phone_number was explicitly cleared, and a
//     cache load racing an invalidation could repopulate stale data.
//  9. (deep pass) Credential stripping was shallow: nested profile /
//     portalData objects (and case-variant keys on req.user) leaked through
//     /me, /login and optional-auth responses.
// 10. (deep pass) GET /me's email fallback skipped the revocation check the
//     guard applies; the Google handover nulled the Firestore password but
//     left the pre-registered Firebase Auth password alive; and
//     validate-session accepted a missing sessionId.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const fs = require('fs');
const path = require('path');
const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const sessionModule = require('../middleware/session');
const authRouter = require('../routes/auth.routes');
const { optionalAuth } = require('../middleware/auth');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');
const { verifyAppSessionToken } = require('../utils/app-session');

describe('improve: auth/security', () => {
  let api;

  beforeAll(() => {
    const optionalRouter = express.Router();
    optionalRouter.get('/optional', optionalAuth, (req, res) => res.json({ user: req.user || null }));
    api = startHarness('/api/auth', authRouter, {
      extraRoutes: [{ path: '/t', router: optionalRouter }]
    });
  });

  afterAll(() => api.close());

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    sessionModule.sessionCache.flushAll();
    firebase.auth.verifyIdToken.mockReset();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  describe('optionalAuth parity with authMiddleware', () => {
    test('a revoked Firebase session is treated as a guest, not signed-in', async () => {
      firebase.__seed('users', 'STU1', {
        ...USERS.student,
        sessions_revoked_at: new Date(Date.now() + 60_000).toISOString()
      });
      firebase.auth.verifyIdToken.mockResolvedValue({
        uid: 'STU1', email: USERS.student.email, email_verified: true,
        auth_time: Math.floor(Date.now() / 1000) - 3600
      });

      const res = await api.get('/t/optional', { token: 'firebase-id-token' });
      expect(res.status).toBe(200);
      expect(res.body.user).toBeNull();
    });

    test('an active Firebase session still attaches the user', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student });
      firebase.auth.verifyIdToken.mockResolvedValue({
        uid: 'STU1', email: USERS.student.email, email_verified: true,
        auth_time: Math.floor(Date.now() / 1000)
      });

      const res = await api.get('/t/optional', { token: 'firebase-id-token' });
      expect(res.status).toBe(200);
      expect(res.body.user).toMatchObject({ id: 'STU1', role: 'student' });
    });

    test('verified-email fallback attaches a legacy uid/doc-id mismatch', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student });
      firebase.auth.verifyIdToken.mockResolvedValue({
        uid: 'legacy-firebase-uid', email: USERS.student.email, email_verified: true,
        auth_time: Math.floor(Date.now() / 1000)
      });

      const res = await api.get('/t/optional', { token: 'firebase-id-token' });
      expect(res.status).toBe(200);
      expect(res.body.user).toMatchObject({ id: 'STU1' });
    });

    test('an unverified email cannot use the fallback to take over an account', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student });
      firebase.auth.verifyIdToken.mockResolvedValue({
        uid: 'legacy-firebase-uid', email: USERS.student.email, email_verified: false,
        auth_time: Math.floor(Date.now() / 1000)
      });

      const res = await api.get('/t/optional', { token: 'firebase-id-token' });
      expect(res.status).toBe(200);
      expect(res.body.user).toBeNull();
    });
  });

  describe('POST /refresh-session', () => {
    const token = () => tokenFor(USERS.student);

    beforeEach(() => {
      firebase.__seed('users', 'STU1', { ...USERS.student });
    });

    test('an unknown session cannot be created by refreshing', async () => {
      const res = await api.post('/api/auth/refresh-session', { sessionId: 'never-seen' }, { token: token() });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('SESSION_EXPIRED');
    });

    test('a live session (created via validate-session) still refreshes', async () => {
      const created = await api.post(
        '/api/auth/validate-session',
        { sessionId: 'sid-live', lastActivity: Date.now() },
        { token: token() }
      );
      expect(created.status).toBe(200);

      const res = await api.post('/api/auth/refresh-session', { sessionId: 'sid-live' }, { token: token() });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    test('a timed-out session cannot be resurrected by refreshing', async () => {
      sessionModule.updateSessionActivity(
        'STU1', 'sid-stale', Date.now() - sessionModule.SESSION_TIMEOUT_MS - 1000
      );

      const res = await api.post('/api/auth/refresh-session', { sessionId: 'sid-stale' }, { token: token() });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('SESSION_EXPIRED');
      expect(sessionModule.getSessionData('STU1', 'sid-stale')).toBeNull();
    });
  });

  describe('GET /me email fallback', () => {
    // Signed token for a user with no stored record (guard passes it through);
    // /me then resolves the account by the token's email address.
    const ghostToken = () => tokenFor({
      id: 'GHOST1', registration_number: 'GHOST1', name: 'Ghost',
      email: USERS.student.email, role: 'student', is_active: true
    });

    test('an inactive fallback account is refused, mirroring authMiddleware', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student, is_active: false });

      const res = await api.get('/api/auth/me', { token: ghostToken() });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('ACCOUNT_INACTIVE');
    });

    test('an active fallback account is still returned (legacy behaviour preserved)', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student, password: 'hash' });

      const res = await api.get('/api/auth/me', { token: ghostToken() });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ id: 'STU1' });
      expect(res.body.data.password).toBeUndefined();
    });
  });

  describe('POST /login legacy password_hash records', () => {
    test('signs in against a hash stored under password_hash', async () => {
      firebase.__seed('users', 'STU1', {
        ...USERS.student,
        password_hash: await bcrypt.hash('LegacyPass1', 4)
      });

      const res = await api.post('/api/auth/login', { registration_number: 'STU1', password: 'LegacyPass1' });
      expect(res.status).toBe(200);
      expect(res.body.data.appAccessToken).toBeTruthy();
      expect(res.body.data.user.password).toBeUndefined();
    });

    test('a wrong password against a legacy hash is still a 401', async () => {
      firebase.__seed('users', 'STU1', {
        ...USERS.student,
        password_hash: await bcrypt.hash('LegacyPass1', 4)
      });

      const res = await api.post('/api/auth/login', { registration_number: 'STU1', password: 'nope' });
      expect(res.status).toBe(401);
    });
  });

  describe('session guard', () => {
    test('an explicitly cleared (null) live field replaces the token claim', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student, department: null });
      const payload = verifyAppSessionToken(tokenFor(USERS.student));

      const verdict = await guard.evaluateSession(payload.user, payload);
      expect(verdict.allowed).toBe(true);
      expect(verdict.user.department).toBeNull();
    });

    test('a null profile_picture in the record falls back to the token claim', async () => {
      const picture = 'https://lh3.googleusercontent.com/a/photo.jpg';
      firebase.__seed('users', 'STU1', { ...USERS.student, profile_picture: null });
      const payload = verifyAppSessionToken(tokenFor({ ...USERS.student, profile_picture: picture }));

      const verdict = await guard.evaluateSession(payload.user, payload);
      expect(verdict.allowed).toBe(true);
      expect(verdict.user.profile_picture).toBe(picture);
    });

    test('a null year in the record falls back to the token claim', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student, year: null });
      const payload = verifyAppSessionToken(tokenFor(USERS.student));

      const verdict = await guard.evaluateSession(payload.user, payload);
      expect(verdict.allowed).toBe(true);
      expect(verdict.user.year).toBe(USERS.student.year);
    });

    test('an absent live field still falls back to the token claim', async () => {
      const record = { ...USERS.student };
      delete record.section;
      firebase.__seed('users', 'STU1', record);
      const payload = verifyAppSessionToken(tokenFor(USERS.student));

      const verdict = await guard.evaluateSession(payload.user, payload);
      expect(verdict.allowed).toBe(true);
      expect(verdict.user.section).toBe(USERS.student.section);
    });

    test('revoking a missing user does not create a stub document', async () => {
      await guard.revokeUserSessions('GHOST9');
      expect(firebase.__read('users', 'GHOST9')).toBeUndefined();
    });

    test('revoking an existing user still stores the revocation stamp', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student });

      await guard.revokeUserSessions('STU1');
      expect(firebase.__read('users', 'STU1').sessions_revoked_at).toBeTruthy();
    });
  });

  describe('deep pass: app-session JWT verification', () => {
    const signRaw = (payload, options = {}) => jwt.sign(payload, process.env.JWT_SECRET, {
      issuer: 'iterasn-hub', audience: 'iter-native-clients', expiresIn: '1h', ...options
    });

    test('a correctly-signed token with the wrong alg (HS384) is rejected', () => {
      const token = signRaw(
        { sessionType: 'iter-app', user: { id: 'STU1', role: 'admin' } },
        { algorithm: 'HS384' }
      );
      expect(() => verifyAppSessionToken(token)).toThrow();
    });

    test('a correctly-signed token without exp is rejected (no immortal sessions)', () => {
      const token = jwt.sign(
        { sessionType: 'iter-app', user: { id: 'STU1', role: 'admin' } },
        process.env.JWT_SECRET,
        { issuer: 'iterasn-hub', audience: 'iter-native-clients' }
      );
      expect(() => verifyAppSessionToken(token)).toThrow();
    });

    test('a token of a foreign sessionType sharing the secret/audience is rejected', () => {
      const foreign = signRaw({ sessionType: 'calendar-feed', user: { id: 'ADM1', role: 'admin' } });
      expect(() => verifyAppSessionToken(foreign)).toThrow();
      const untyped = jwt.sign(
        { user: { id: 'ADM1', role: 'admin' } }, process.env.JWT_SECRET,
        { issuer: 'iterasn-hub', audience: 'iter-native-clients', expiresIn: '1h' }
      );
      expect(() => verifyAppSessionToken(untyped)).toThrow();
    });

    test('alg=none and wrong-secret tokens stay rejected (anchors)', () => {
      const none = jwt.sign(
        { sessionType: 'iter-app', user: { id: 'ADM1' } }, '',
        { algorithm: 'none', issuer: 'iterasn-hub', audience: 'iter-native-clients', expiresIn: '1h' }
      );
      expect(() => verifyAppSessionToken(none)).toThrow();
      const forged = jwt.sign(
        { sessionType: 'iter-app', user: { id: 'ADM1' } }, 'wrong-secret',
        { issuer: 'iterasn-hub', audience: 'iter-native-clients', expiresIn: '1h' }
      );
      expect(() => verifyAppSessionToken(forged)).toThrow();
    });

    test('production refuses to boot with a weak or placeholder JWT_SECRET', () => {
      const savedNodeEnv = process.env.NODE_ENV;
      const savedSecret = process.env.JWT_SECRET;
      process.env.NODE_ENV = 'production';
      process.env.JWT_SECRET = 'your-super-secret-jwt-key-change-this-in-production';
      try {
        jest.isolateModules(() => {
          expect(() => require('../utils/app-session')).toThrow(/JWT_SECRET/);
        });
      } finally {
        if (savedNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedNodeEnv;
        if (savedSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = savedSecret;
      }
      // The already-loaded module is unaffected and still verifies tokens.
      expect(verifyAppSessionToken(tokenFor(USERS.student)).user.id).toBe('STU1');
    });
  });

  describe('deep pass: session guard stale claims, demo gate and cache race', () => {
    test('demoMode tokens do not bypass the guard in production', async () => {
      const savedNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        const verdict = await guard.evaluateSession(
          { id: 'ADM1', role: 'admin' }, { demoMode: true, iat: 1 }
        );
        expect(verdict.allowed).toBe(false);
      } finally {
        if (savedNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedNodeEnv;
      }
    });

    test('a null live role downgrades an admin token claim instead of keeping it', async () => {
      firebase.__seed('users', 'ADM1', { ...USERS.admin, role: null });
      const payload = verifyAppSessionToken(tokenFor(USERS.admin));
      const verdict = await guard.evaluateSession(payload.user, payload);
      expect(verdict.allowed).toBe(true);
      expect(verdict.user.role).toBe('student');
    });

    test('a missing live role downgrades a teacher token claim instead of keeping it', async () => {
      const record = { ...USERS.teacher };
      delete record.role;
      firebase.__seed('users', 'TCH1', record);
      const payload = verifyAppSessionToken(tokenFor(USERS.teacher));
      const verdict = await guard.evaluateSession(payload.user, payload);
      expect(verdict.user.role).toBe('student');
    });

    test('an unrecognised live role is not trusted as a privilege claim', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student, role: 'superuser' });
      const payload = verifyAppSessionToken(tokenFor({ ...USERS.student, role: 'superuser' }));
      const verdict = await guard.evaluateSession(payload.user, payload);
      expect(verdict.user.role).toBe('student');
    });

    test('an explicitly cleared (null) phone_number replaces the token claim', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student, phone_number: null });
      const payload = verifyAppSessionToken(tokenFor({ ...USERS.student, phone_number: '9999999999' }));
      const verdict = await guard.evaluateSession(payload.user, payload);
      expect(verdict.allowed).toBe(true);
      expect(verdict.user.phone_number).toBeNull();
    });

    test('live registration_number and branch replace / fill token claims', async () => {
      firebase.__seed('users', 'STU1', {
        ...USERS.student, registration_number: 'STU1-NEW', branch: 'ECE'
      });
      const payload = verifyAppSessionToken(tokenFor(USERS.student));
      const verdict = await guard.evaluateSession(payload.user, payload);
      expect(verdict.user.registration_number).toBe('STU1-NEW');
      expect(verdict.user.branch).toBe('ECE');
    });

    test('a cache load racing an invalidation cannot repopulate the cache with the stale record', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student });
      const payload = verifyAppSessionToken(tokenFor(USERS.student));

      const originalCollection = firebase.db.collection;
      let releaseGate;
      let signalEntered;
      const entered = new Promise((resolve) => { signalEntered = resolve; });
      const gate = new Promise((resolve) => { releaseGate = resolve; });
      let gated = false;
      firebase.db.collection = (name) => {
        const base = originalCollection(name);
        if (name !== 'users') return base;
        return {
          ...base,
          doc(id) {
            const ref = base.doc(id);
            if (String(id) !== 'STU1' || gated) return ref;
            gated = true;
            return {
              ...ref,
              get: async () => {
                const snapshot = await ref.get(); // snapshot of the pre-change record
                signalEntered();
                await gate;
                return snapshot;
              }
            };
          }
        };
      };

      try {
        const inFlight = guard.evaluateSession(payload.user, payload);
        await entered; // the stale record is loaded and parked before caching

        // Admin deactivates the account and invalidates the cache (the admin
        // routes' order) while the first lookup is still in flight.
        firebase.__seed('users', 'STU1', { ...USERS.student, is_active: false });
        guard.invalidateLiveUser('STU1');
        releaseGate();

        await inFlight; // the in-flight request may have linearised before the change
        const after = await guard.evaluateSession(payload.user, payload);
        expect(after).toMatchObject({ allowed: false, reason: 'inactive' });
      } finally {
        firebase.db.collection = originalCollection;
      }
    });
  });

  describe('deep pass: nested credential stripping', () => {
    const nestedSecrets = {
      Password: 'TOP-SECRET-CASE',
      passwordHash: 'TOP-SECRET-HASH',
      refreshToken: 'TOP-SECRET-REFRESH',
      profile: {
        name: 'Asha Student',
        password: 'NESTED-SECRET-PROFILE',
        registrationNumber: 'STU1'
      },
      portalData: {
        profile: { registrationNumber: 'STU1', refresh_token: 'NESTED-SECRET-PORTAL' },
        credentials: { password: 'NESTED-SECRET-CREDS', username: 'STU1' },
        token: 'NESTED-SECRET-TOKEN',
        history: [{ password: 'NESTED-SECRET-ARRAY' }, { note: 'keep-me' }]
      }
    };
    const markers = [
      'TOP-SECRET-CASE', 'TOP-SECRET-HASH', 'TOP-SECRET-REFRESH',
      'NESTED-SECRET-PROFILE', 'NESTED-SECRET-PORTAL', 'NESTED-SECRET-CREDS',
      'NESTED-SECRET-TOKEN', 'NESTED-SECRET-ARRAY'
    ];

    test('GET /me strips credentials nested in profile/portalData and arrays', async () => {
      firebase.__seed('users', 'STU1', {
        ...USERS.student,
        ...nestedSecrets,
        sessions_revoked_at: '2001-01-01T00:00:00.000Z'
      });

      const res = await api.get('/api/auth/me', { token: tokenFor(USERS.student) });
      expect(res.status).toBe(200);
      const text = JSON.stringify(res.body);
      markers.forEach((marker) => expect(text).not.toContain(marker));
      expect(res.body.data.sessions_revoked_at).toBeUndefined();
      expect(res.body.data.profile.name).toBe('Asha Student');
      // portalData subtree is dropped entirely from auth responses (fat
      // normalized snapshot: 63,778B seeded, /auth/me 64,104B -> 312B,
      // probe-auth-portaldata.js); clients fetch it via /soa/me instead.
      expect(res.body.data.portalData).toBeUndefined();
      expect(res.body.data.name).toBe('Asha Student');
      expect(res.body.data.registration_number).toBe('STU1');
      expect(res.body.data.role).toBe('student');
      // Strip shapes only the response copy: the stored record keeps portalData.
      expect(firebase.__read('users', 'STU1').portalData.profile.registrationNumber).toBe('STU1');
    });

    test('POST /login strips nested credentials from the returned user', async () => {
      firebase.__seed('users', 'STU1', {
        ...USERS.student,
        ...nestedSecrets,
        password: await bcrypt.hash('Student@123', 4)
      });

      const res = await api.post('/api/auth/login', { registration_number: 'STU1', password: 'Student@123' });
      expect(res.status).toBe(200);
      const text = JSON.stringify(res.body.data.user);
      markers.forEach((marker) => expect(text).not.toContain(marker));
      expect(res.body.data.user.portalData).toBeUndefined();
      expect(res.body.data.user.registration_number).toBe('STU1');
    });

    test('req.user (optionalAuth, Firebase branch) carries no nested credentials', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student, ...nestedSecrets });
      firebase.auth.verifyIdToken.mockResolvedValue({
        uid: 'STU1', email: USERS.student.email, email_verified: true,
        auth_time: Math.floor(Date.now() / 1000)
      });

      const res = await api.get('/t/optional', { token: 'firebase-id-token' });
      expect(res.status).toBe(200);
      expect(res.body.user).not.toBeNull();
      const text = JSON.stringify(res.body.user);
      markers.forEach((marker) => expect(text).not.toContain(marker));
      expect(res.body.user.profile.name).toBe('Asha Student');
    });
  });

  describe('deep pass: /me fallback, Google handover and session bootstrap', () => {
    const ghostToken = () => tokenFor({
      id: 'GHOST1', registration_number: 'GHOST1', name: 'Ghost',
      email: USERS.student.email, role: 'student', is_active: true
    });

    test('GET /me email fallback refuses an account whose sessions were revoked', async () => {
      firebase.__seed('users', 'STU1', {
        ...USERS.student,
        sessions_revoked_at: new Date(Date.now() + 60_000).toISOString()
      });

      const res = await api.get('/api/auth/me', { token: ghostToken() });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('SESSION_REVOKED');
    });

    test('Google handover also rotates the pre-registered Firebase Auth password', async () => {
      firebase.auth.updateUser.mockClear();
      firebase.auth.revokeRefreshTokens.mockClear();
      firebase.__seed('users', 'STU1', {
        ...USERS.student,
        email_verified: false,
        password: await bcrypt.hash('AttackerChosen1', 4)
      });
      firebase.auth.verifyIdToken.mockResolvedValue({
        uid: 'google-uid-1', email: USERS.student.email, name: 'Asha',
        email_verified: true, auth_time: Math.floor(Date.now() / 1000)
      });

      const res = await api.post('/api/auth/google-login', { idToken: 'token' });
      expect(res.status).toBe(200);
      expect(firebase.__read('users', 'STU1').password).toBeNull();
      expect(firebase.auth.updateUser).toHaveBeenCalledWith(
        'STU1', { password: expect.any(String) }
      );
      const rotated = firebase.auth.updateUser.mock.calls[0][1].password;
      expect(rotated.length).toBeGreaterThanOrEqual(32);
      expect(rotated).not.toBe('AttackerChosen1');
      expect(firebase.auth.revokeRefreshTokens).toHaveBeenCalledWith('STU1');
    });

    test('a Google token without a uid is a 401, not a 500', async () => {
      firebase.auth.verifyIdToken.mockResolvedValue({
        email: 'someone@iter.edu', email_verified: true
      });
      const res = await api.post('/api/auth/google-login', { idToken: 'token' });
      expect(res.status).toBe(401);
    });

    test('validate-session requires a string sessionId (no undefined-session bootstrap)', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student });
      const token = tokenFor(USERS.student);

      const missing = await api.post(
        '/api/auth/validate-session', { lastActivity: Date.now() }, { token }
      );
      expect(missing.status).toBe(400);

      const nonString = await api.post(
        '/api/auth/validate-session',
        { sessionId: 12345, lastActivity: Date.now() },
        { token }
      );
      expect(nonString.status).toBe(400);
    });

    test('register-student ignores role/status injection fields (anchor)', async () => {
      const res = await api.post('/api/auth/register-student', {
        name: 'Injected', registration_number: 'STU999', email: 'inject@iter.edu',
        password: 'secret12', department: 'CSE', year: '2', section: 'B',
        role: 'admin', is_active: false, email_verified: true,
        approval_status: 'approved', id: 'ADM1', sessions_revoked_at: '2099-01-01T00:00:00.000Z'
      });
      expect(res.status).toBe(201);
      const stored = firebase.__read('users', 'STU999');
      expect(stored).toMatchObject({
        role: 'student', is_active: true, email_verified: false
      });
      expect(stored.approval_status).toBeUndefined();
      expect(stored.sessions_revoked_at).toBeUndefined();
      expect(res.body.data.user).toMatchObject({ id: 'STU999', role: 'student' });
      expect(verifyAppSessionToken(res.body.data.appAccessToken).user.role).toBe('student');
    });
  });

  describe('CORS whitelist in server/index.js', () => {
    test("a '*' entry is not honoured as an allow-all wildcard", () => {
      const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
      expect(source).not.toContain("corsWhitelist.includes('*')");
      expect(source).not.toContain('whitelisted || wildcard');
    });
  });
});
