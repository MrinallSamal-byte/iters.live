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

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const fs = require('fs');
const path = require('path');
const express = require('express');
const bcrypt = require('bcrypt');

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

  describe('CORS whitelist in server/index.js', () => {
    test("a '*' entry is not honoured as an allow-all wildcard", () => {
      const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
      expect(source).not.toContain("corsWhitelist.includes('*')");
      expect(source).not.toContain('whitelisted || wildcard');
    });
  });
});
