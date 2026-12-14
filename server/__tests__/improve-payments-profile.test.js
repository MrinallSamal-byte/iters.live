/** @jest-environment node */

// Phase 2 regressions (improve-2026-12-14): payment amount/status/ownership
// trust, replay, profile mass-assignment, and avatar upload hardening.
// Controller-logic cases that the routes/auth layer would mask (ghost user,
// credential fields already stripped by auth, non-string fields the route
// validator rejects first) are exercised by calling the controllers directly.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { PassThrough } = require('stream');
const sharp = require('sharp');

const uploadTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'improve-payprof-'));
process.env.UPLOAD_DIR = uploadTmpRoot;

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const paymentRouter = require('../routes/payment.routes');
const profileRouter = require('../routes/profile.routes');
const paymentController = require('../controllers/payment.controller');
const profileController = require('../controllers/profile.controller');
const { handleMulterError } = require('../config/multer');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');
const { compositeDocId } = require('../utils/doc-id.util');

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('not-a-real-png-but-the-signature-is-right')
]);

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader(name, value) { this.headers[name] = value; }
  };
}

function multipart(field, filename, contentType, content) {
  const boundary = '----improvePayProfBoundary';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\n` +
    `Content-Type: ${contentType}\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    body: Buffer.concat([head, content, tail]),
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
  };
}

// pdfkit compresses content streams and writes text as hex glyph runs.
function pdfText(pdf) {
  let inflated = '';
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match;
  const raw = pdf.toString('latin1');
  while ((match = streamRe.exec(raw)) !== null) {
    try { inflated += zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1'); } catch (_) { /* font streams etc. */ }
  }
  const decoded = [...inflated.matchAll(/<([0-9A-Fa-f]+)>/g)]
    .map((chunk) => Buffer.from(chunk[1], 'hex').toString('latin1'))
    .join(' ');
  return `${inflated} ${decoded}`;
}

describe('improve: payments and profile audit fixes', () => {
  let payApi;
  let profApi;
  let studentToken;

  beforeAll(() => {
    payApi = startHarness('/api/payments', paymentRouter);
    profApi = startHarness('/api', profileRouter);
    studentToken = tokenFor(USERS.student);
  });

  afterAll(async () => {
    await Promise.all([payApi.close(), profApi.close()]);
    delete process.env.UPLOAD_DIR;
    fs.rmSync(uploadTmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    Object.values(USERS).forEach((user) => firebase.__seed('users', user.id, user));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  const pay = (overrides = {}) => payApi.post('/api/payments', {
    amount: 5000, semester: '5', category: 'Semester Fee', paymentMethod: 'upi', ...overrides
  }, { token: studentToken });

  describe('POST /api/payments trust boundaries', () => {
    test('client-spoofed status, userId, role, reconciled and transactionId are ignored', async () => {
      const res = await pay({
        status: 'completed', userId: 'STU2', role: 'admin',
        reconciled: true, reconciledBy: 'STU1', transactionId: 'SPOOFED'
      });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('pending');
      const [stored] = firebase.__all('payments');
      expect(stored).toMatchObject({
        userId: 'STU1', status: 'pending', reconciled: false, reconciledBy: null
      });
      expect(stored.transactionId).not.toBe('SPOOFED');
    });

    test('a partially numeric amount ("100abc") is rejected, not parsed as 100', async () => {
      const res = await pay({ amount: '100abc' });
      expect(res.status).toBe(400);
      expect(firebase.__all('payments')).toHaveLength(0);
    });

    test('two concurrent identical submits record only one payment (replay race)', async () => {
      firebase.__setLatency(30);
      const [first, second] = await Promise.all([pay(), pay()]);
      firebase.__setLatency(0);

      expect([first.status, second.status].sort()).toEqual([200, 409]);
      expect(firebase.__all('payments')).toHaveLength(1);
    });
  });

  describe('cross-instance duplicate claim (transactional payment_claims)', () => {
    // Mirrors the controller's deterministic claim id for STU1's default
    // payment: semester "5", category "Semester Fee", amount 5000 (500000 paise).
    const claimIdFor = (overrides = {}) => compositeDocId(
      'payclaim',
      overrides.userId || 'STU1',
      overrides.semKey || '5',
      overrides.catKey || 'semester fee',
      overrides.amountPaise ?? 500000
    );

    const seedClaim = (claimId, expiresAt, extra = {}) => firebase.__seed('payment_claims', claimId, {
      userId: 'STU1', semester: '5', category: 'Semester Fee', amount: 5000,
      amountPaise: 500000, paymentId: 'PAYOTHERINSTANCE',
      createdAt: new Date().toISOString(), expiresAt, ...extra
    });

    test('a live claim from another instance blocks the duplicate atomically: 409 and no payment written', async () => {
      const claimId = claimIdFor();
      seedClaim(claimId, new Date(Date.now() + 60 * 1000).toISOString());

      const res = await pay();

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('DUPLICATE_PAYMENT');
      expect(firebase.__all('payments')).toHaveLength(0);
      expect(firebase.__read('payment_claims', claimId).paymentId).toBe('PAYOTHERINSTANCE');
    });

    test('an expired claim is overwritten atomically: 200, one payment, claim now points at it', async () => {
      const claimId = claimIdFor();
      seedClaim(claimId, new Date(Date.now() - 1000).toISOString());

      const res = await pay();

      expect(res.status).toBe(200);
      expect(firebase.__all('payments')).toHaveLength(1);
      const claim = firebase.__read('payment_claims', claimId);
      expect(claim.paymentId).toBe(res.body.data.paymentId);
      expect(Date.parse(claim.expiresAt)).toBeGreaterThan(Date.now());
    });

    test('same semester via a raw variant ("Semester 5" after "5") is still a duplicate: 409', async () => {
      expect((await pay({ semester: '5' })).status).toBe(200);

      const repeat = await pay({ semester: 'Semester 5' });

      expect(repeat.status).toBe(409);
      expect(repeat.body.code).toBe('DUPLICATE_PAYMENT');
      expect(firebase.__all('payments')).toHaveLength(1);
    });

    test('different semester, same amount/category, within the window is a different payment: 200', async () => {
      expect((await pay({ semester: 'Semester 5' })).status).toBe(200);
      expect((await pay({ semester: 'Semester 6' })).status).toBe(200);

      expect(firebase.__all('payments')).toHaveLength(2);
      expect(firebase.__all('payment_claims')).toHaveLength(2);
    });

    test('a digit run before the semester label does not shadow it: "Batch 2025 Semester 5" duplicates "Semester 5": 409', async () => {
      expect((await pay({ semester: 'Batch 2025 Semester 5' })).status).toBe(200);
      // The stored semester field stays exactly as sent; only the claim key changes.
      expect(firebase.__all('payments')[0].semester).toBe('Batch 2025 Semester 5');

      const repeat = await pay({ semester: 'Semester 5' });

      expect(repeat.status).toBe(409);
      expect(repeat.body.code).toBe('DUPLICATE_PAYMENT');
      expect(firebase.__all('payments')).toHaveLength(1);

      // A different labelled semester is still a different payment.
      expect((await pay({ semester: 'Batch 2025 Semester 6' })).status).toBe(200);
      expect(firebase.__all('payments')).toHaveLength(2);
      expect(firebase.__all('payment_claims')).toHaveLength(2);
    });

    test('separator and abbreviation variants of the semester label share the claim key: "Semester-5", "Semester: 5", "Sem 5" are duplicates of "Semester 5"', async () => {
      expect((await pay({ semester: 'Semester 5' })).status).toBe(200);

      for (const variant of ['Semester-5', 'Semester: 5', 'Sem 5']) {
        const repeat = await pay({ semester: variant });
        expect(repeat.status).toBe(409);
        expect(repeat.body.code).toBe('DUPLICATE_PAYMENT');
      }
      expect(firebase.__all('payments')).toHaveLength(1);

      expect((await pay({ semester: 'Semester-6' })).status).toBe(200);
      expect(firebase.__all('payments')).toHaveLength(2);
      expect(firebase.__all('payment_claims')).toHaveLength(2);
    });

    test('the same payment long after the first is allowed (existing contract)', async () => {
      firebase.__seed('payments', 'PAYOLD10MIN', {
        paymentId: 'PAYOLD10MIN', userId: 'STU1', category: 'Semester Fee', amount: 5000,
        semester: '5', status: 'pending',
        createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString()
      });
      const claimId = claimIdFor();
      seedClaim(claimId, new Date(Date.now() - 10 * 60 * 1000).toISOString(), { paymentId: 'PAYOLD10MIN' });

      const res = await pay();

      expect(res.status).toBe(200);
      expect(firebase.__read('payment_claims', claimId).paymentId).toBe(res.body.data.paymentId);
    });

    test('claim normalisation: a live "tuition fee" claim blocks "Tuition Fee" paid as "5000.00"', async () => {
      const claimId = claimIdFor({ catKey: 'tuition fee' });
      seedClaim(claimId, new Date(Date.now() + 60 * 1000).toISOString(), { category: 'tuition fee' });

      const res = await pay({ category: 'Tuition Fee', amount: '5000.00' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('DUPLICATE_PAYMENT');
      expect(firebase.__all('payments')).toHaveLength(0);
    });

    test('transaction failure: 500 with no partial payment or claim, and an immediate retry succeeds', async () => {
      const originalRunTransaction = firebase.db.runTransaction;
      firebase.db.runTransaction = jest.fn(async () => { throw new Error('contention exhausted'); });
      let res;
      try {
        res = await pay();
      } finally {
        firebase.db.runTransaction = originalRunTransaction;
      }

      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({ success: false, error: 'Failed to process payment' });
      expect(firebase.__all('payments')).toHaveLength(0);
      expect(firebase.__all('payment_claims')).toHaveLength(0);

      const retry = await pay();

      expect(retry.status).toBe(200);
      expect(firebase.__all('payments')).toHaveLength(1);
      expect(firebase.__all('payment_claims')).toHaveLength(1);
    });
  });

  describe('createPayment controller validation (behind the route validator)', () => {
    const directPay = (body) => {
      const res = mockRes();
      return paymentController.createPayment({ user: { ...USERS.student }, body }, res).then(() => res);
    };

    test('non-string category/description and oversized fields are rejected, nothing stored', async () => {
      const cases = [
        { amount: 100, semester: '5', category: { x: 1 }, paymentMethod: 'upi' },
        { amount: 100, semester: 'x'.repeat(33), category: 'Tuition Fee', paymentMethod: 'upi' },
        { amount: 100, semester: '5', category: 'x'.repeat(101), paymentMethod: 'upi' },
        { amount: 100, semester: '5', category: 'Tuition Fee', paymentMethod: 'x'.repeat(51) },
        { amount: 100, semester: '5', category: 'Tuition Fee', paymentMethod: 'upi', description: ['a'] },
        { amount: true, semester: '5', category: 'Tuition Fee', paymentMethod: 'upi' }
      ];
      for (const body of cases) {
        const res = await directPay(body);
        expect(res.statusCode).toBe(400);
      }
      expect(firebase.__all('payments')).toHaveLength(0);
    });

    test('missing body is a 400, not a 500 from destructuring undefined', async () => {
      const res = mockRes();
      await paymentController.createPayment({ user: { ...USERS.student } }, res);
      expect(res.statusCode).toBe(400);
    });

    test('a numeric semester from older clients is still accepted', async () => {
      const res = await directPay({ amount: 100, semester: 5, category: 'Tuition Fee', paymentMethod: 'upi' });
      expect(res.statusCode).toBe(200);
      expect(firebase.__all('payments')).toHaveLength(1);
      // Stored as the validated string form, not the raw numeric input.
      expect(firebase.__all('payments')[0].semester).toBe('5');
      expect(typeof firebase.__all('payments')[0].semester).toBe('string');
    });
  });

  describe('payment reads: ownership, traversal ids, receipt date', () => {
    const seedOtherPayment = () => firebase.__seed('payments', 'PAYOTHER', {
      paymentId: 'PAYOTHER', userId: 'STU2', amount: 500, status: 'completed',
      semester: '5', category: 'Tuition Fee', paymentMethod: 'UPI', description: '',
      studentName: 'Ravi Student', studentRegNo: 'STU2', studentEmail: 'ravi@iter.edu',
      transactionId: 'TXNOTHER', paymentDate: '2024-01-01T00:00:00.000Z', createdAt: '2024-01-01T00:00:00.000Z'
    });

    test("another student's payment details and receipt stay forbidden (IDOR)", async () => {
      seedOtherPayment();
      expect((await payApi.get('/api/payments/PAYOTHER', { token: studentToken })).status).toBe(403);
      expect((await payApi.get('/api/payments/PAYOTHER/receipt', { token: studentToken })).status).toBe(403);
    });

    test('unknown and path-traversal payment ids are 404, not 500', async () => {
      expect((await payApi.get('/api/payments/PAYMISSING', { token: studentToken })).status).toBe(404);
      expect((await payApi.get('/api/payments/..%2F..%2Fusers%2FSTU1', { token: studentToken })).status).toBe(404);

      const res = mockRes();
      await paymentController.getPaymentDetails(
        { user: { ...USERS.student }, params: { paymentId: '../../users/STU1' } }, res
      );
      expect(res.statusCode).toBe(404);
    });

    test('history contains only the caller\'s payments', async () => {
      seedOtherPayment();
      firebase.__seed('payments', 'PAYMINE', {
        paymentId: 'PAYMINE', userId: 'STU1', amount: 700, status: 'pending',
        semester: '5', category: 'Exam Fee', paymentMethod: 'UPI',
        paymentDate: '2024-02-01T00:00:00.000Z', createdAt: '2024-02-01T00:00:00.000Z'
      });

      const res = await payApi.get('/api/payments', { token: studentToken });
      expect(res.status).toBe(200);
      expect(res.body.data.map((payment) => payment.paymentId)).toEqual(['PAYMINE']);
    });

    test('receipt prints the stored payment date, not the day it was downloaded', async () => {
      firebase.__seed('payments', 'PAYOLD', {
        paymentId: 'PAYOLD', userId: 'STU1', amount: 42, status: 'completed',
        semester: '5', category: 'Tuition Fee', paymentMethod: 'UPI', description: '',
        studentName: 'Asha Student', studentRegNo: 'STU1', studentEmail: 'asha@iter.edu',
        transactionId: 'TXNOLD', paymentDate: '2020-01-02T03:04:05.000Z', createdAt: '2020-01-02T03:04:05.000Z'
      });

      const res = new PassThrough();
      res.setHeader = () => {};
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      const finished = new Promise((resolve) => res.on('end', resolve));
      await paymentController.downloadReceipt({ user: { ...USERS.student }, params: { paymentId: 'PAYOLD' } }, res);
      await finished;

      const pdf = Buffer.concat(chunks);
      expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
      const text = pdfText(pdf);
      expect(text).toContain('2020');
      expect(['2/1/2020', '02/01/2020', '1/2/2020', '01/02/2020'].some((d) => text.includes(d))).toBe(true);
    });
  });

  describe('PUT /api/users/me mass assignment', () => {
    test('role, email, id, is_active and password in the body are ignored', async () => {
      const res = await profApi.put('/api/users/me', {
        phone: '12345', role: 'admin', email: 'evil@iter.edu', id: 'ADM1',
        is_active: false, password: 'pwned-password', registration_number: 'HACKED'
      }, { token: studentToken });

      expect(res.status).toBe(200);
      const stored = firebase.__read('users', 'STU1');
      expect(stored).toMatchObject({
        role: 'student', email: 'asha@iter.edu', is_active: true,
        registration_number: 'STU1', phone_number: '12345'
      });
      expect(stored.password).toBeUndefined();
      expect(res.body.data.role).toBe('student');
    });

    test('updating a missing user is 404 and creates no stub document', async () => {
      const res = mockRes();
      await profileController.updateProfile({ user: { id: 'GHOST' }, body: { phone: '12345' } }, res);
      expect(res.statusCode).toBe(404);
      expect(firebase.__read('users', 'GHOST')).toBeUndefined();
    });

    test('getCurrentUser never returns credential fields', async () => {
      const res = mockRes();
      await profileController.getCurrentUser({
        user: { id: 'TCH1', role: 'teacher', name: 'Dr Teacher', password: 'p', password_hash: 'h' }
      }, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.password).toBeUndefined();
      expect(res.body.data.password_hash).toBeUndefined();
    });

    test('getCurrentUser strips credentials at any depth and case variant, keeping nested non-credentials', async () => {
      const res = mockRes();
      await profileController.getCurrentUser({
        user: {
          id: 'TCH1', role: 'teacher', name: 'Dr Teacher',
          Password: 'CAPS-SECRET', password_hash: 'TOP-HASH',
          profile: { registrationNumber: 'TCH1', password_hash: 'NESTED-HASH', name: 'Dr Teacher' },
          portalData: {
            profile: { registrationNumber: 'TCH1', refresh_token: 'RT-SECRET' },
            credentials: { username: 'TCH1', password: 'CREDS-SECRET' }
          },
          history: [{ note: 'keep-me', password: 'ARRAY-SECRET' }]
        }
      }, res);

      expect(res.statusCode).toBe(200);
      const serialized = JSON.stringify(res.body.data);
      for (const secret of ['CAPS-SECRET', 'TOP-HASH', 'NESTED-HASH', 'RT-SECRET', 'CREDS-SECRET', 'ARRAY-SECRET']) {
        expect(serialized).not.toContain(secret);
      }
      expect(res.body.data.Password).toBeUndefined();
      expect(res.body.data.profile.registrationNumber).toBe('TCH1');
      expect(res.body.data.profile.name).toBe('Dr Teacher');
      expect(res.body.data.portalData.profile).toEqual({ registrationNumber: 'TCH1' });
      expect(res.body.data.portalData.credentials).toBeUndefined();
      expect(res.body.data.history).toEqual([{ note: 'keep-me' }]);
      expect(res.body.data.name).toBe('Dr Teacher');
    });

    test('updateProfile response strips nested credentials from the fresh DB read, stored primary keeps its hash', async () => {
      firebase.__seed('users', 'STU1', {
        ...USERS.student,
        password: 'PRIMARY-HASH-KEEP',
        password_hash: 'LEGACY-HASH-KEEP',
        profile: { name: 'Asha Student', password_hash: 'NESTED-HASH-KEEP' },
        portalData: { profile: { registrationNumber: 'STU1', refreshToken: 'RT-KEEP-OUT' } }
      });
      const res = mockRes();
      await profileController.updateProfile(
        { user: { id: 'STU1' }, body: { phone: '9999999999' } }, res
      );

      expect(res.statusCode).toBe(200);
      const serialized = JSON.stringify(res.body.data);
      for (const secret of ['PRIMARY-HASH-KEEP', 'LEGACY-HASH-KEEP', 'NESTED-HASH-KEEP', 'RT-KEEP-OUT']) {
        expect(serialized).not.toContain(secret);
      }
      expect(res.body.data.phone_number).toBe('9999999999');
      expect(res.body.data.profile).toEqual({ name: 'Asha Student' });

      // Redaction shapes only the response copy: the stored record still
      // carries its hashes (login verifies against them).
      const stored = firebase.__read('users', 'STU1');
      expect(stored.password).toBe('PRIMARY-HASH-KEEP');
      expect(stored.password_hash).toBe('LEGACY-HASH-KEEP');
      expect(stored.profile.password_hash).toBe('NESTED-HASH-KEEP');
      expect(stored.portalData.profile.refreshToken).toBe('RT-KEEP-OUT');
    });
  });

  describe('profile photo upload', () => {
    const avatarsDir = () => path.join(uploadTmpRoot, 'avatars');
    const avatarFiles = () => (fs.existsSync(avatarsDir()) ? fs.readdirSync(avatarsDir()).sort() : []);

    test('a real PNG uploads end-to-end and is stored under a generated name', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student });
      const { body, headers } = multipart('avatar', 'photo.png', 'image/png', PNG_BYTES);
      const res = await profApi.upload('/api/profile/photo', body, headers, { token: studentToken });

      expect(res.status).toBe(200);
      expect(res.body.data.profile_pic).toMatch(/^\/static\/uploads\/avatars\/[0-9a-f-]+\.png$/);
      expect(firebase.__read('users', 'STU1').profile_picture).toBe(res.body.data.profile_pic);
      expect(avatarFiles()).toHaveLength(1);
    });

    test('HTML bytes declared as image/png are rejected and not kept on disk', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student });
      const before = avatarFiles();
      const { body, headers } = multipart('avatar', 'x.png', 'image/png', Buffer.from('<html><script>alert(1)</script></html>'));
      const res = await profApi.upload('/api/profile/photo', body, headers, { token: studentToken });

      expect(res.status).toBe(400);
      expect(avatarFiles()).toEqual(before);
      expect(firebase.__read('users', 'STU1').profile_picture).toBeUndefined();
    });

    test('a traversal filename cannot escape the avatars directory or the public URL', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'improve-upload-'));
      const filePath = path.join(dir, 'evil.png');
      fs.writeFileSync(filePath, PNG_BYTES);
      const res = mockRes();
      await profileController.uploadPhoto({
        user: { id: 'STU1' },
        file: { filename: '../../evil.png', path: filePath, mimetype: 'image/png', size: PNG_BYTES.length }
      }, res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data.profile_pic).toBe('/static/uploads/avatars/evil.png');
      expect(res.body.data.profile_pic).not.toContain('..');
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // 688,818-byte probe fixture (see perf-images report), re-encoded here:
    // delivery goes from the full PNG to a <=512px JPEG q80, original removed.
    test('a 2000x2000 PNG is resized to a <=512px JPEG smaller than the original, with no orphan left', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'improve-upload-'));
      try {
        const width = 2000;
        const height = 2000;
        const raw = Buffer.alloc(width * height * 3);
        let i = 0;
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            raw[i++] = (x >> 3) & 255;
            raw[i++] = (y >> 3) & 255;
            raw[i++] = ((x ^ y) >> 2) & 255;
          }
        }
        const filePath = path.join(dir, 'big.png');
        await sharp(raw, { raw: { width, height, channels: 3 } }).png().toFile(filePath);
        const beforeSize = fs.statSync(filePath).size;
        const res = mockRes();
        await profileController.uploadPhoto({
          user: { id: 'STU1' },
          file: { filename: 'big.png', path: filePath, mimetype: 'image/png', size: beforeSize }
        }, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.data.profile_pic).toBe('/static/uploads/avatars/big.jpg');
        expect(fs.existsSync(filePath)).toBe(false);
        const resizedPath = path.join(dir, 'big.jpg');
        expect(fs.readdirSync(dir).sort()).toEqual(['big.jpg']);
        const meta = await sharp(resizedPath).metadata();
        expect(meta.format).toBe('jpeg');
        expect(meta.width).toBeLessThanOrEqual(512);
        expect(meta.height).toBeLessThanOrEqual(512);
        expect(fs.statSync(resizedPath).size).toBeLessThan(beforeSize);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 30000);

    test('a GIF avatar is stored untouched (resize would flatten animation to a JPEG still)', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'improve-upload-'));
      try {
        // 1x1 transparent GIF89a.
        const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
        const filePath = path.join(dir, 'anim.gif');
        fs.writeFileSync(filePath, gif);
        const res = mockRes();
        await profileController.uploadPhoto({
          user: { id: 'STU1' },
          file: { filename: 'anim.gif', path: filePath, mimetype: 'image/gif', size: gif.length }
        }, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.data.profile_pic).toBe('/static/uploads/avatars/anim.gif');
        expect(fs.readFileSync(filePath).equals(gif)).toBe(true);
        expect(fs.readdirSync(dir).sort()).toEqual(['anim.gif']);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    test('uploading for a missing user is 404, deletes the file, and creates no stub', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'improve-upload-'));
      const filePath = path.join(dir, 'ghost.png');
      fs.writeFileSync(filePath, PNG_BYTES);
      const res = mockRes();
      await profileController.uploadPhoto({
        user: { id: 'GHOST' },
        file: { filename: 'ghost.png', path: filePath, mimetype: 'image/png', size: PNG_BYTES.length }
      }, res);

      expect(res.statusCode).toBe(404);
      expect(fs.existsSync(filePath)).toBe(false);
      expect(firebase.__read('users', 'GHOST')).toBeUndefined();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    test('deleting the photo of a missing user is 404 and creates no stub', async () => {
      const res = mockRes();
      await profileController.deletePhoto({ user: { id: 'GHOST' } }, res);
      expect(res.statusCode).toBe(404);
      expect(firebase.__read('users', 'GHOST')).toBeUndefined();
    });

    test('deleting the photo resets to the default avatar', async () => {
      firebase.__seed('users', 'STU1', { ...USERS.student, profile_picture: '/static/uploads/avatars/x.png' });
      const res = await profApi.delete('/api/profile/photo', { token: studentToken });
      expect(res.status).toBe(200);
      expect(firebase.__read('users', 'STU1').profile_picture).toBe('/assets/default-avatar.svg');
    });
  });

  describe('multer error handling', () => {
    test('internal upload errors do not leak server paths to the client', () => {
      const res = mockRes();
      handleMulterError(new Error('ENOENT: open /home/secret/uploads/avatars/x.png'), {}, res, jest.fn());
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toBe('File upload failed.');
      expect(res.body.error).not.toContain('secret');
    });

    test('file-type rejections keep their explanatory message', () => {
      const res = mockRes();
      handleMulterError(new Error('Invalid file type. Only JPG, PNG, GIF, and WEBP images are allowed.'), {}, res, jest.fn());
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toContain('Invalid file type');
    });
  });
});
