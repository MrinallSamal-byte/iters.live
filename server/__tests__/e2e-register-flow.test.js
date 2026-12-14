/** @jest-environment node */

// End-to-end registration lifecycle, on top of the patterns in
// auth.routes.test.js (route-harness + fake-firebase). This file fills the
// gaps that file leaves open; it does not re-assert its isolated cases:
//   * the full chain register-student -> login -> GET /me, with the stored
//     record enriched afterwards (legacy password_hash, fat portalData,
//     nested profile password) so /me and /login must sanitize a live record
//     that was really registered through the endpoint;
//   * short-password boundary (5 chars rejected, 6 accepted, the rejected
//     attempt does not burn the registration number) and the exact
//     errors[] field shape on both register endpoints;
//   * role/is_active/approval injection continued through login + /me
//     (the stored record and the register token alone, already covered by
//     the improve-auth-security anchor, do not prove the session that
//     follows is still a plain student session), including promotion to
//     'teacher' via the student endpoint;
//   * teacher registration issuing no session at all (response shape and
//     headers) while absorbing admin/approved/active injection;
//   * duplicate registration_number error *shape* (exact 409 body, no
//     token, original record byte-identical, original password still the
//     only one that works);
//   * a registration number claimed by another pre-existing account
//     (seeded victim, both directions across student/teacher), and one
//     claimed as a stored field by a Google-created account whose
//     document id is its Firebase uid rather than the registration number.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const bcrypt = require('bcrypt');
const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const router = require('../routes/auth.routes');
const { verifyAppSessionToken } = require('../utils/app-session');
const { startHarness } = require('../test-utils/route-harness');

const studentBody = (overrides = {}) => ({
  name: 'E2E Student',
  registration_number: 'E2ESTU1',
  email: 'e2e-student@iter.edu',
  password: 'Student@123',
  department: 'CSE',
  year: '2',
  section: 'B',
  ...overrides
});

const teacherBody = (overrides = {}) => ({
  name: 'E2E Teacher',
  registration_number: 'E2ETCH1',
  email: 'e2e-teacher@iter.edu',
  password: 'Teacher@123',
  department: 'CSE',
  ...overrides
});

function expectNoCredentialKeys(user) {
  expect(user.password).toBeUndefined();
  expect(user.password_hash).toBeUndefined();
  expect(user.portalData).toBeUndefined();
}

describe('e2e registration lifecycle', () => {
  let api;

  beforeAll(() => {
    api = startHarness('/api/auth', router);
  });

  afterAll(() => api.close());

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    firebase.auth.verifyIdToken.mockReset();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  test('register-student -> login -> /me returns the sanitized self (register and login tokens)', async () => {
    const registered = await api.post('/api/auth/register-student', studentBody());

    expect(registered.status).toBe(201);
    expect(registered.body.success).toBe(true);
    expect(registered.body.data.user).toMatchObject({
      id: 'E2ESTU1',
      registration_number: 'E2ESTU1',
      name: 'E2E Student',
      email: 'e2e-student@iter.edu',
      department: 'CSE',
      year: 2,
      section: 'B',
      role: 'student',
      is_active: true
    });
    expectNoCredentialKeys(registered.body.data.user);
    expect(typeof registered.body.data.appAccessToken).toBe('string');
    expect(registered.body.data.refreshToken).toBeNull();

    // The token issued at registration already authenticates /me.
    const meFromRegisterToken = await api.get('/api/auth/me', { token: registered.body.data.appAccessToken });
    expect(meFromRegisterToken.status).toBe(200);
    expect(meFromRegisterToken.body.data).toMatchObject({
      id: 'E2ESTU1', registration_number: 'E2ESTU1', role: 'student', is_active: true
    });
    expectNoCredentialKeys(meFromRegisterToken.body.data);

    // The registered password really logs in.
    const login = await api.post('/api/auth/login', {
      registration_number: 'E2ESTU1', password: 'Student@123'
    });
    expect(login.status).toBe(200);
    expect(login.body.data.user).toMatchObject({ id: 'E2ESTU1', role: 'student' });
    expectNoCredentialKeys(login.body.data.user);
    expect(verifyAppSessionToken(login.body.data.appAccessToken).user).toMatchObject({
      id: 'E2ESTU1', role: 'student'
    });

    // Enrich the stored record the way legacy/portal-synced rows look, then
    // re-run login + /me: responses must still be sanitized, while the
    // stored record keeps its portalData (stripping is response-only).
    await firebase.db.collection('users').doc('E2ESTU1').update({
      password_hash: 'LEGACY-HASH-MARKER',
      portalData: {
        profile: { registrationNumber: 'E2ESTU1', note: 'PORTALDATA-MARKER' },
        credentials: { password: 'PORTAL-CREDENTIALS-MARKER' }
      },
      profile: { name: 'E2E Student', password: 'NESTED-PASSWORD-MARKER' }
    });
    guard.invalidateLiveUser('E2ESTU1');

    const relogin = await api.post('/api/auth/login', {
      registration_number: 'E2ESTU1', password: 'Student@123'
    });
    expect(relogin.status).toBe(200);
    expect(JSON.stringify(relogin.body.data.user)).not.toContain('LEGACY-HASH-MARKER');
    expect(JSON.stringify(relogin.body.data.user)).not.toContain('PORTALDATA-MARKER');
    expect(JSON.stringify(relogin.body.data.user)).not.toContain('PORTAL-CREDENTIALS-MARKER');
    expect(JSON.stringify(relogin.body.data.user)).not.toContain('NESTED-PASSWORD-MARKER');
    expectNoCredentialKeys(relogin.body.data.user);

    const me = await api.get('/api/auth/me', { token: relogin.body.data.appAccessToken });
    expect(me.status).toBe(200);
    expect(me.body.data).toMatchObject({
      id: 'E2ESTU1',
      registration_number: 'E2ESTU1',
      name: 'E2E Student',
      email: 'e2e-student@iter.edu',
      role: 'student',
      is_active: true
    });
    expectNoCredentialKeys(me.body.data);
    expect(me.body.data.profile).toMatchObject({ name: 'E2E Student' });
    expect(me.body.data.profile.password).toBeUndefined();
    expect(JSON.stringify(me.body)).not.toContain('LEGACY-HASH-MARKER');
    expect(JSON.stringify(me.body)).not.toContain('PORTALDATA-MARKER');
    expect(firebase.__read('users', 'E2ESTU1').portalData.profile.note).toBe('PORTALDATA-MARKER');
  });

  test('short student password -> 400 errors[] field shape, nothing stored, 6-char boundary then succeeds', async () => {
    const weak = await api.post('/api/auth/register-student', studentBody({ password: 'a1b2c' }));

    expect(weak.status).toBe(400);
    expect(weak.body.success).toBe(false);
    expect(weak.body.message).toBe('Password must be 6-128 characters');
    expect(weak.body.data).toBeUndefined();
    expect(Array.isArray(weak.body.errors)).toBe(true);
    expect(weak.body.errors).toHaveLength(1);
    expect(weak.body.errors[0]).toMatchObject({
      type: 'field',
      path: 'password',
      msg: 'Password must be 6-128 characters',
      location: 'body'
    });
    // The submitted credential must not be echoed back in the error detail.
    expect(weak.body.errors[0]).not.toHaveProperty('value');
    expect(JSON.stringify(weak.body)).not.toContain('a1b2c');
    expect(firebase.__read('users', 'E2ESTU1')).toBeUndefined();
    expect(firebase.__all('users')).toHaveLength(0);

    // The rejected attempt did not burn the registration number: the same
    // payload with a 6-character password (the boundary) registers.
    const boundary = await api.post('/api/auth/register-student', studentBody({ password: 'a1b2c3' }));
    expect(boundary.status).toBe(201);
    await expect(bcrypt.compare('a1b2c3', firebase.__read('users', 'E2ESTU1').password)).resolves.toBe(true);
  });

  test('short teacher password -> 400 errors[] field shape, nothing stored', async () => {
    const weak = await api.post('/api/auth/register-teacher', teacherBody({ password: 'tch12' }));

    expect(weak.status).toBe(400);
    expect(weak.body.success).toBe(false);
    expect(weak.body.message).toBe('Password must be 6-128 characters');
    expect(weak.body.errors).toHaveLength(1);
    expect(weak.body.errors[0]).toMatchObject({
      type: 'field',
      path: 'password',
      msg: 'Password must be 6-128 characters',
      location: 'body'
    });
    expect(weak.body.errors[0]).not.toHaveProperty('value');
    expect(JSON.stringify(weak.body)).not.toContain('tch12');
    expect(firebase.__read('users', 'E2ETCH1')).toBeUndefined();
    expect(firebase.__all('users')).toHaveLength(0);
  });

  test('role/is_active injection via register-student cannot self-promote to admin through login + /me', async () => {
    const res = await api.post('/api/auth/register-student', studentBody({
      registration_number: 'E2ESTU2',
      email: 'inject-admin@iter.edu',
      role: 'admin',
      is_active: false,
      email_verified: true,
      approval_status: 'approved',
      id: 'ADM1',
      sessions_revoked_at: '2099-01-01T00:00:00.000Z',
      portalData: { injected: 'PORTALDATA-INJECTED-MARKER' }
    }));

    expect(res.status).toBe(201);
    expect(res.body.data.user).toMatchObject({ id: 'E2ESTU2', role: 'student', is_active: true });

    const stored = firebase.__read('users', 'E2ESTU2');
    expect(stored).toMatchObject({ role: 'student', is_active: true, email_verified: false });
    expect(stored.approval_status).toBeUndefined();
    expect(stored.sessions_revoked_at).toBeUndefined();
    expect(stored.portalData).toBeUndefined();
    expect(stored.password_hash).toBeUndefined();
    expect(firebase.__read('users', 'ADM1')).toBeUndefined();
    expect(verifyAppSessionToken(res.body.data.appAccessToken).user).toMatchObject({
      id: 'E2ESTU2', role: 'student', is_active: true
    });

    // is_active:false was ignored, so the account can log in — but the
    // session it gets (and /me on it) is still a plain student session.
    const login = await api.post('/api/auth/login', {
      registration_number: 'E2ESTU2', password: 'Student@123'
    });
    expect(login.status).toBe(200);
    expect(verifyAppSessionToken(login.body.data.appAccessToken).user.role).toBe('student');

    const me = await api.get('/api/auth/me', { token: login.body.data.appAccessToken });
    expect(me.status).toBe(200);
    expect(me.body.data).toMatchObject({ id: 'E2ESTU2', role: 'student', is_active: true });
    expect(JSON.stringify(me.body)).not.toContain('PORTALDATA-INJECTED-MARKER');
  });

  test('role injection via register-student cannot self-promote to teacher', async () => {
    const res = await api.post('/api/auth/register-student', studentBody({
      registration_number: 'E2ESTU3',
      email: 'inject-teacher@iter.edu',
      role: 'teacher',
      approval_status: 'approved'
    }));

    expect(res.status).toBe(201);
    expect(firebase.__read('users', 'E2ESTU3')).toMatchObject({ role: 'student', is_active: true });
    expect(verifyAppSessionToken(res.body.data.appAccessToken).user.role).toBe('student');

    const login = await api.post('/api/auth/login', {
      registration_number: 'E2ESTU3', password: 'Student@123'
    });
    expect(login.status).toBe(200);

    const me = await api.get('/api/auth/me', { token: login.body.data.appAccessToken });
    expect(me.status).toBe(200);
    expect(me.body.data).toMatchObject({ id: 'E2ESTU3', role: 'student' });
  });

  test('register-teacher -> pending: injection ignored, no session issued, login refused', async () => {
    const res = await api.post('/api/auth/register-teacher', teacherBody({
      role: 'admin',
      is_active: true,
      approval_status: 'approved',
      email_verified: true
    }));

    expect(res.status).toBe(201);
    // Exact pending shape: success + pendingApproval + message, nothing
    // session-shaped (no data/token fields, no cookie).
    expect(res.body).toEqual({
      success: true,
      pendingApproval: true,
      message: 'Teacher account request received. An administrator must approve it before you can sign in.'
    });
    expect(res.body.data?.appAccessToken).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('appAccessToken');
    expect(JSON.stringify(res.body)).not.toContain('accessToken');
    expect(res.headers['set-cookie']).toBeUndefined();

    const stored = firebase.__read('users', 'E2ETCH1');
    expect(stored).toMatchObject({
      role: 'teacher', is_active: false, approval_status: 'pending', email_verified: false
    });
    await expect(bcrypt.compare('Teacher@123', stored.password)).resolves.toBe(true);

    const login = await api.post('/api/auth/login', {
      registration_number: 'E2ETCH1', password: 'Teacher@123'
    });
    expect(login.status).toBe(403);
    expect(login.body).toEqual({ success: false, message: 'Account is inactive.' });

    const me = await api.get('/api/auth/me');
    expect(me.status).toBe(401);
    expect(me.body.success).toBe(false);
  });

  test('duplicate registration_number -> exact 409 shape, original record and password untouched', async () => {
    const first = await api.post('/api/auth/register-student', studentBody());
    expect(first.status).toBe(201);
    const original = firebase.__read('users', 'E2ESTU1');

    const duplicate = await api.post('/api/auth/register-student', studentBody({
      name: 'Attacker Copy',
      email: 'attacker-copy@iter.edu',
      password: 'Attacker@123'
    }));
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toEqual({ success: false, message: 'User already exists' });
    expect(JSON.stringify(duplicate.body)).not.toContain('appAccessToken');
    expect(firebase.__read('users', 'E2ESTU1')).toEqual(original);
    expect(firebase.__all('users')).toHaveLength(1);

    // Same registration number *and* the victim's email: the email guard
    // answers first, with its own exact 409 shape.
    const duplicateWithVictimEmail = await api.post('/api/auth/register-student', studentBody({
      name: 'Attacker Copy', password: 'Attacker@123'
    }));
    expect(duplicateWithVictimEmail.status).toBe(409);
    expect(duplicateWithVictimEmail.body).toEqual({
      success: false, message: 'An account with this email already exists'
    });
    expect(firebase.__read('users', 'E2ESTU1')).toEqual(original);

    // The duplicate attempts' password does not work; the original does.
    const attackerLogin = await api.post('/api/auth/login', {
      registration_number: 'E2ESTU1', password: 'Attacker@123'
    });
    expect(attackerLogin.status).toBe(401);
    expect(attackerLogin.body.data).toBeUndefined();

    const ownerLogin = await api.post('/api/auth/login', {
      registration_number: 'E2ESTU1', password: 'Student@123'
    });
    expect(ownerLogin.status).toBe(200);
    expect(ownerLogin.body.data.user).toMatchObject({ name: 'E2E Student', email: 'e2e-student@iter.edu' });
  });

  test('registration_number claimed by another existing user -> 409 both ways, no takeover', async () => {
    // Victim teacher (doc id == registration number, as password accounts are).
    firebase.__seed('users', 'CLM1001', {
      id: 'CLM1001',
      registration_number: 'CLM1001',
      name: 'Victim Teacher',
      email: 'victim-teacher@iter.edu',
      role: 'teacher',
      department: 'CSE',
      is_active: true,
      password: await bcrypt.hash('Victim@123', 4)
    });
    const victimTeacher = firebase.__read('users', 'CLM1001');

    const claimAsStudent = await api.post('/api/auth/register-student', {
      name: 'Claimant', registration_number: 'CLM1001', email: 'claimant@iter.edu',
      password: 'Attacker@123', department: 'CSE', year: '1', section: 'A', role: 'admin'
    });
    expect(claimAsStudent.status).toBe(409);
    expect(claimAsStudent.body).toEqual({ success: false, message: 'User already exists' });
    expect(firebase.__read('users', 'CLM1001')).toEqual(victimTeacher);

    const attackerLogin = await api.post('/api/auth/login', {
      registration_number: 'CLM1001', password: 'Attacker@123'
    });
    expect(attackerLogin.status).toBe(401);

    const victimLogin = await api.post('/api/auth/login', {
      registration_number: 'CLM1001', password: 'Victim@123'
    });
    expect(victimLogin.status).toBe(200);
    expect(victimLogin.body.data.user).toMatchObject({
      id: 'CLM1001', name: 'Victim Teacher', role: 'teacher'
    });

    // Reverse direction: a teacher registration cannot claim a student's
    // existing registration number either.
    firebase.__seed('users', 'CLM2002', {
      id: 'CLM2002',
      registration_number: 'CLM2002',
      name: 'Victim Student',
      email: 'victim-student@iter.edu',
      role: 'student',
      department: 'CSE',
      is_active: true,
      password: await bcrypt.hash('Victim@123', 4)
    });
    const victimStudent = firebase.__read('users', 'CLM2002');

    const claimAsTeacher = await api.post('/api/auth/register-teacher', {
      name: 'Claimant', registration_number: 'CLM2002', email: 'claimant2@iter.edu',
      password: 'Attacker@123', department: 'CSE'
    });
    expect(claimAsTeacher.status).toBe(409);
    expect(claimAsTeacher.body).toEqual({ success: false, message: 'User already exists' });
    expect(firebase.__read('users', 'CLM2002')).toEqual(victimStudent);
    expect(firebase.__all('users')).toHaveLength(2);
  });

  test('registration_number claimed as a field by a Google-created account (doc id is the Firebase uid) -> 409', async () => {
    // Google sign-up stores the account under its Firebase uid and carries
    // the registration number only as a field. Creating a password account
    // with that number (different email, so the email guard passes) must
    // still be refused: one registration number belongs to one account.
    firebase.__seed('users', 'googleuid123', {
      id: 'googleuid123',
      registration_number: 'GOOGLE_AB12',
      name: 'Google Victim',
      email: 'google-victim@iter.edu',
      role: 'student',
      is_active: true,
      email_verified: true
    });

    const asStudent = await api.post('/api/auth/register-student', {
      name: 'Claimant', registration_number: 'GOOGLE_AB12', email: 'claimant@iter.edu',
      password: 'Attacker@123', department: 'CSE', year: '1', section: 'A'
    });
    expect(asStudent.status).toBe(409);
    expect(asStudent.body).toEqual({ success: false, message: 'User already exists' });
    expect(firebase.__read('users', 'GOOGLE_AB12')).toBeUndefined();

    const asTeacher = await api.post('/api/auth/register-teacher', teacherBody({
      registration_number: 'GOOGLE_AB12', email: 'claimant2@iter.edu', password: 'Attacker@123'
    }));
    expect(asTeacher.status).toBe(409);
    expect(asTeacher.body).toEqual({ success: false, message: 'User already exists' });
    expect(firebase.__read('users', 'GOOGLE_AB12')).toBeUndefined();
    expect(firebase.__all('users')).toHaveLength(1);
    expect(firebase.__read('users', 'googleuid123')).toMatchObject({
      registration_number: 'GOOGLE_AB12', email: 'google-victim@iter.edu'
    });
  });
});
