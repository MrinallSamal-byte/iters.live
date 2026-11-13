/** @jest-environment node */

// Regression tests for the second audit pass (account integrity, error handling,
// downloads, bulk import). Each test fails on the code as it was before the fix.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const http = require('http');
const bcrypt = require('bcrypt');

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const authRouter = require('../routes/auth.routes');
const adminRouter = require('../routes/admin.routes');
const userRouter = require('../routes/user.routes');
const profileRouter = require('../routes/profile.routes');
const errorHandler = require('../middleware/errorHandler');
const apiJsonDefault = require('../middleware/api-json-default');
const bulkService = require('../services/bulk-operations.service');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('audit fixes', () => {
  let api;

  beforeAll(() => {
    api = startHarness('/api/auth', authRouter, {
      extraRoutes: [
        { path: '/api/admin', router: adminRouter },
        { path: '/api/users', router: userRouter },
        { path: '/api', router: profileRouter }
      ]
    });
  });

  afterAll(() => api.close());

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    firebase.auth.verifyIdToken.mockReset();
    firebase.auth.updateUser.mockClear();
    firebase.auth.revokeRefreshTokens.mockClear();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  describe('POST /auth/google-login', () => {
    test('never overwrites an existing document that already has the Firebase uid', async () => {
      // The admin changed this user's email, so the email lookup misses, but
      // users/<uid> exists and holds a teacher account.
      firebase.__seed('users', 'g-uid-1', {
        name: 'Dr Real', email: 'old@iter.edu', role: 'teacher', department: 'CSE',
        is_active: true, sessions_revoked_at: '2020-01-01T00:00:00.000Z'
      });
      firebase.auth.verifyIdToken.mockResolvedValue({
        uid: 'g-uid-1', email: 'new@gmail.com', name: 'Dr Real', email_verified: true
      });

      const res = await api.post('/api/auth/google-login', { idToken: 't' });

      expect(res.status).toBe(200);
      expect(res.body.data.isNewUser).toBe(false);
      expect(firebase.__read('users', 'g-uid-1')).toMatchObject({
        role: 'teacher',
        email: 'old@iter.edu',
        sessions_revoked_at: '2020-01-01T00:00:00.000Z'
      });
    });

    test('a deactivated account found by uid stays locked out', async () => {
      firebase.__seed('users', 'g-uid-2', { name: 'Gone', email: 'old2@iter.edu', role: 'student', is_active: false });
      firebase.auth.verifyIdToken.mockResolvedValue({ uid: 'g-uid-2', email: 'other@gmail.com', email_verified: true });

      const res = await api.post('/api/auth/google-login', { idToken: 't' });

      expect(res.status).toBe(403);
      expect(firebase.__read('users', 'g-uid-2').is_active).toBe(false);
    });

    test('an unverified Google email cannot create an account', async () => {
      firebase.auth.verifyIdToken.mockResolvedValue({ uid: 'g3', email: 'someone@gmail.com', email_verified: false });

      const res = await api.post('/api/auth/google-login', { idToken: 't' });

      expect(res.status).toBe(401);
      expect(firebase.__all('users')).toHaveLength(0);
    });

    test('a new verified Google user is stored with a lower-cased email', async () => {
      firebase.auth.verifyIdToken.mockResolvedValue({ uid: 'g4', email: 'Mixed.Case@Gmail.com', name: 'Mixed', email_verified: true });

      const res = await api.post('/api/auth/google-login', { idToken: 't' });

      expect(res.status).toBe(200);
      expect(res.body.data.isNewUser).toBe(true);
      expect(firebase.__read('users', 'g4')).toMatchObject({ email: 'mixed.case@gmail.com', role: 'student', email_verified: true });
    });

    test('hands a self-registered, unverified account to the verified owner of the email', async () => {
      // Someone registered victim@gmail.com with a password they know.
      firebase.__seed('users', 'STU9', {
        id: 'STU9', registration_number: 'STU9', name: 'Victim', email: 'victim@gmail.com',
        role: 'student', department: 'CSE', year: 1, is_active: true,
        password: await bcrypt.hash('attacker-known', 4), email_verified: false
      });
      const attackerToken = tokenFor({ id: 'STU9', registration_number: 'STU9', name: 'Victim', role: 'student', email: 'victim@gmail.com' });
      await wait(1100); // the attacker's session predates the owner's sign-in

      firebase.auth.verifyIdToken.mockResolvedValue({ uid: 'g-victim', email: 'victim@gmail.com', email_verified: true });
      const res = await api.post('/api/auth/google-login', { idToken: 't' });

      expect(res.status).toBe(200);
      const stored = firebase.__read('users', 'STU9');
      expect(stored.password).toBeNull();
      expect(stored.email_verified).toBe(true);
      expect(stored.sessions_revoked_at).toBeTruthy();
      expect(res.body.data.user.password).toBeUndefined();

      // The attacker's old session is dead; the owner's fresh one works.
      expect((await api.get('/api/auth/me', { token: attackerToken })).status).toBe(401);
      expect((await api.get('/api/auth/me', { token: res.body.data.appAccessToken })).status).toBe(200);
    });
  });

  describe('PUT /users/password', () => {
    beforeEach(async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student, password: await bcrypt.hash('current-pass1', 4) });
    });

    test('a wrong current password is a 400, not a 401 (401 signs the web client out)', async () => {
      const res = await api.put('/api/users/password', { currentPassword: 'nope', newPassword: 'brand-new-pass1' }, { token: tokenFor(USERS.student) });

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/incorrect/i);
    });

    test('rotates the Firebase Auth credential and its refresh tokens too', async () => {
      const res = await api.put('/api/users/password', { currentPassword: 'current-pass1', newPassword: 'brand-new-pass1' }, { token: tokenFor(USERS.student) });

      expect(res.status).toBe(200);
      expect(firebase.auth.updateUser).toHaveBeenCalledWith('STU1', { password: 'brand-new-pass1' });
      expect(firebase.auth.revokeRefreshTokens).toHaveBeenCalledWith('STU1');
    });
  });

  describe('POST /auth/logout', () => {
    test('ends the caller\'s session server-side', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student });
      const token = tokenFor(USERS.student);
      await wait(1100);

      expect((await api.post('/api/auth/logout', {}, { token })).status).toBe(200);
      expect(firebase.__read('users', 'STU1').sessions_revoked_at).toBeTruthy();
      expect((await api.get('/api/auth/me', { token })).status).toBe(401);
    });

    test('requires a session', async () => {
      expect((await api.post('/api/auth/logout', {})).status).toBe(401);
    });
  });

  describe('PUT /users/me', () => {
    test('an empty phone clears the field instead of failing the whole save', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student, phone_number: '12345' });

      const res = await api.put('/api/users/me', { name: 'Asha', phone: '' }, { token: tokenFor(USERS.student) });

      expect(res.status).toBe(200);
      expect(firebase.__read('users', 'STU1').phone_number).toBeNull();
    });

    test('a malformed phone is still rejected', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student });
      const res = await api.put('/api/users/me', { phone: 'call me' }, { token: tokenFor(USERS.student) });
      expect(res.status).toBe(400);
    });
  });

  describe('admin user creation', () => {
    beforeEach(() => firebase.__seed('users', 'ADM1', { ...USERS.admin }));

    const body = (overrides = {}) => ({
      name: 'New Person', registration_number: 'NEW001', email: 'New.Person@Iter.edu',
      password: 'longenough1', role: 'student', ...overrides
    });

    test('stores the email lower-cased', async () => {
      const res = await api.post('/api/admin/users', body(), { token: tokenFor(USERS.admin) });

      expect(res.status).toBe(201);
      expect(firebase.__read('users', 'NEW001').email).toBe('new.person@iter.edu');
    });

    test('rejects an email another account already uses, whatever its case', async () => {
      await api.post('/api/admin/users', body(), { token: tokenFor(USERS.admin) });

      const res = await api.post('/api/admin/users', body({ registration_number: 'NEW002', email: 'NEW.PERSON@iter.edu' }), { token: tokenFor(USERS.admin) });

      expect(res.status).toBe(409);
      expect(firebase.__read('users', 'NEW002')).toBeUndefined();
    });
  });

  describe('errorHandler', () => {
    test('does not throw on a numeric error code (Firestore / gRPC errors)', () => {
      const res = {
        headersSent: false,
        statusCode: null,
        setHeader: jest.fn(),
        status(code) { this.statusCode = code; return this; },
        json: jest.fn()
      };
      const error = Object.assign(new Error('missing index'), { code: 9, statusCode: 400 });

      expect(() => errorHandler(error, { id: 'req-1' }, res, jest.fn())).not.toThrow();
      expect(res.statusCode).toBe(400);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-1' }));
    });
  });

  describe('apiJsonDefault', () => {
    let server;
    let port;
    let filePath;

    beforeAll((done) => {
      filePath = path.join(os.tmpdir(), `audit-download-${process.pid}.pdf`);
      fs.writeFileSync(filePath, '%PDF-1.4 test');

      const app = express();
      app.use('/api', apiJsonDefault);
      app.get('/api/download', (req, res) => res.download(filePath, 'doc.pdf'));
      app.get('/api/file', (req, res) => res.sendFile(filePath));
      app.get('/api/plain', (req, res) => res.send(JSON.stringify({ ok: true })));
      server = http.createServer(app).listen(0, '127.0.0.1', () => {
        port = server.address().port;
        done();
      });
    });

    afterAll((done) => {
      fs.rmSync(filePath, { force: true });
      server.close(done);
    });

    const contentType = (route) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: route }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.headers['content-type']));
      }).on('error', reject);
    });

    test('file downloads keep their real type instead of application/json', async () => {
      expect(await contentType('/api/download')).toMatch(/application\/pdf/);
      expect(await contentType('/api/file')).toMatch(/application\/pdf/);
    });

    test('ordinary responses still default to JSON', async () => {
      expect(await contentType('/api/plain')).toMatch(/application\/json/);
    });
  });

  describe('bulk import parsing', () => {
    test('a UTF-8 BOM does not corrupt the first column name', async () => {
      const file = path.join(os.tmpdir(), `audit-bom-${process.pid}.csv`);
      fs.writeFileSync(file, '﻿username,email,role\nSTU100,s100@iter.edu,student\n');
      try {
        const rows = await bulkService.parseCSV(file);
        expect(Object.keys(rows[0])).toContain('username');
        expect(rows[0].username).toBe('STU100');
      } finally {
        fs.rmSync(file, { force: true });
      }
    });

    test('bulk-created users get a lower-cased unique email', async () => {
      firebase.__seed('users', 'EXISTING', { id: 'EXISTING', email: 'taken@iter.edu', role: 'student' });
      const file = path.join(os.tmpdir(), `audit-bulk-${process.pid}.csv`);
      fs.writeFileSync(file, [
        'username,email,role,password',
        'BULK1,Fresh@Iter.edu,student,longenough1',
        'BULK2,TAKEN@iter.edu,student,longenough1',
        'BULK3,fresh@iter.edu,student,longenough1'
      ].join('\n'));
      try {
        const result = await bulkService.bulkCreateUsers(file, 'csv');

        expect(result.success).toBe(1);
        expect(result.failed).toBe(2);
        expect(firebase.__read('users', 'BULK1').email).toBe('fresh@iter.edu');
        expect(firebase.__read('users', 'BULK2')).toBeUndefined();
        expect(firebase.__read('users', 'BULK3')).toBeUndefined();
      } finally {
        fs.rmSync(file, { force: true });
      }
    });
  });
});
