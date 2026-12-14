/** @jest-environment node */

// End-to-end payments lifecycle slice, beyond payments.test.js (basic
// create/dedupe) and improve-payments-profile.test.js (spoofing, claim
// normalisation, IDOR on seeded rows):
//   create (pending, semester string stored verbatim)
//     -> immediate duplicate -> 409 DUPLICATE_PAYMENT
//     -> claim expires (fake-store expiresAt pushed into the past)
//     -> same tuple succeeds again
//   client-style all-pages history loop, stats totals, detail/receipt
//   ownership (403 other / 404 missing / 200 own), receipt headers +
//   filename sanitisation, invalid amount, and the admin-role status pin.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const paymentRouter = require('../routes/payment.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');
const { compositeDocId } = require('../utils/doc-id.util');

describe('e2e payments flow (lifecycle)', () => {
  let api;
  let studentToken;
  let student2Token;
  let adminToken;

  beforeAll(() => {
    api = startHarness('/api/payments', paymentRouter);
    studentToken = tokenFor(USERS.student);
    student2Token = tokenFor(USERS.student2);
    adminToken = tokenFor(USERS.admin);
  });

  afterAll(() => api.close());

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    Object.values(USERS).forEach((user) => firebase.__seed('users', user.id, user));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  // One canonical tuple reused across the lifecycle. "Semester 5" is stored
  // verbatim; only the duplicate-claim key normalises it to "5".
  const TUPLE = {
    amount: 5000, semester: 'Semester 5', category: 'Semester Fee',
    paymentMethod: 'upi', description: 'E2E lifecycle payment'
  };
  const claimIdForTuple = () => compositeDocId('payclaim', 'STU1', '5', 'semester fee', 500000);

  const pay = (overrides = {}, token = studentToken) => api.post('/api/payments', { ...TUPLE, ...overrides }, { token });

  function seedPayment(id, overrides = {}) {
    firebase.__seed('payments', id, {
      paymentId: id,
      userId: 'STU1',
      studentName: 'Asha Student',
      studentEmail: 'asha@iter.edu',
      studentRegNo: 'STU1',
      amount: 1000,
      semester: '5',
      category: 'Semester Fee',
      paymentMethod: 'upi',
      description: '',
      status: 'pending',
      transactionId: `TXN-${id}`,
      paymentDate: '2024-01-01T00:00:00.000Z',
      createdAt: '2024-01-01T00:00:00.000Z',
      reconciled: false,
      reconciledBy: null,
      reconciledAt: null,
      notes: '',
      ...overrides
    });
  }

  // Push a stored claim's expiry into the past, simulating the duplicate
  // window elapsing without waiting 60s. Only expiresAt is touched.
  function expireClaim(claimId) {
    const claim = firebase.__read('payment_claims', claimId);
    expect(claim).toBeTruthy();
    firebase.__seed('payment_claims', claimId, {
      ...claim,
      expiresAt: new Date(Date.now() - 1000).toISOString()
    });
    expect(Date.parse(firebase.__read('payment_claims', claimId).expiresAt)).toBeLessThan(Date.now());
  }

  // Mirrors fetchAllPayments() in client/js/pages/student-payment-history.js:
  // page from 1 while page <= totalPages, pageSize entries per request,
  // totalPages taken from the server (derived from total as fallback).
  // Unlike the client this does NOT de-dupe, so a server-side overlap
  // across pages shows up as a duplicate id here.
  async function fetchAllPages({ paramName = 'pageSize', pageSize = 2, token = studentToken } = {}) {
    const ids = [];
    const pageLengths = [];
    let page = 1;
    let totalPages = 1;
    let pagesFetched = 0;

    while (page <= totalPages) {
      const res = await api.get(`/api/payments?page=${page}&${paramName}=${pageSize}`, { token });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.pagination.page).toBe(page);
      expect(res.body.pagination.limit).toBe(pageSize);

      ids.push(...res.body.data.map((payment) => payment.paymentId));
      pageLengths.push(res.body.data.length);
      pagesFetched += 1;

      const declaredTotalPages = Number(res.body.pagination.totalPages);
      const derivedTotalPages = Number.isFinite(Number(res.body.pagination.total))
        ? Math.ceil(Number(res.body.pagination.total) / pageSize)
        : NaN;
      totalPages = Number.isFinite(declaredTotalPages) && declaredTotalPages > 0
        ? Math.floor(declaredTotalPages)
        : (Number.isFinite(derivedTotalPages) && derivedTotalPages > 0 ? derivedTotalPages : page);
      page += 1;
      if (pagesFetched > 10) break; // never hang the suite on a broken paginator
    }

    return { ids, pageLengths, pagesFetched };
  }

  test('lifecycle: create pending (semester string stored) -> immediate duplicate 409 -> expired claim -> same tuple 200', async () => {
    const created = await pay();
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({ amount: 5000, status: 'pending' });
    expect(created.body.data.paymentId).toMatch(/^PAY[0-9a-f]+$/);
    expect(created.body.data.transactionId).toMatch(/^TXN[0-9a-f]+$/);
    const firstId = created.body.data.paymentId;

    const stored = firebase.__read('payments', firstId);
    expect(stored).toMatchObject({
      userId: 'STU1', status: 'pending', semester: 'Semester 5',
      category: 'Semester Fee', amount: 5000, paymentMethod: 'upi',
      studentName: 'Asha Student', reconciled: false
    });
    expect(typeof stored.semester).toBe('string');

    const claimId = claimIdForTuple();
    const claimBefore = firebase.__read('payment_claims', claimId);
    expect(claimBefore).toMatchObject({ userId: 'STU1', amountPaise: 500000, paymentId: firstId });
    expect(Date.parse(claimBefore.expiresAt)).toBeGreaterThan(Date.now());

    const duplicate = await pay();
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.success).toBe(false);
    expect(duplicate.body.code).toBe('DUPLICATE_PAYMENT');
    expect(firebase.__all('payments')).toHaveLength(1);
    expect(firebase.__all('payment_claims')).toHaveLength(1);

    // Only the claim's expiry moves; the first payment record is untouched.
    expireClaim(claimId);
    expect(firebase.__all('payments')).toHaveLength(1);

    const recreated = await pay();
    expect(recreated.status).toBe(200);
    expect(recreated.body.data.status).toBe('pending');
    expect(recreated.body.data.paymentId).not.toBe(firstId);
    expect(firebase.__all('payments')).toHaveLength(2);
    expect(firebase.__read('payments', recreated.body.data.paymentId)).toMatchObject({
      userId: 'STU1', status: 'pending', semester: 'Semester 5'
    });

    // Same deterministic claim, overwritten in place and live again.
    expect(firebase.__all('payment_claims')).toHaveLength(1);
    const claimAfter = firebase.__read('payment_claims', claimId);
    expect(claimAfter.paymentId).toBe(recreated.body.data.paymentId);
    expect(Date.parse(claimAfter.expiresAt)).toBeGreaterThan(Date.now());
  });

  test('history: client-style all-pages loop (page + pageSize, and the browser limit form) returns the created payment exactly once', async () => {
    const created = await pay();
    expect(created.status).toBe(200);
    const createdId = created.body.data.paymentId;

    seedPayment('PAYSEED1', { paymentDate: '2024-03-04T00:00:00.000Z', createdAt: '2024-03-04T00:00:00.000Z' });
    seedPayment('PAYSEED2', { paymentDate: '2024-03-03T00:00:00.000Z', createdAt: '2024-03-03T00:00:00.000Z' });
    seedPayment('PAYSEED3', { paymentDate: '2024-03-02T00:00:00.000Z', createdAt: '2024-03-02T00:00:00.000Z' });
    seedPayment('PAYSEED4', { paymentDate: '2024-03-01T00:00:00.000Z', createdAt: '2024-03-01T00:00:00.000Z' });
    seedPayment('PAYOTHEROWNED', {
      userId: 'STU2', paymentDate: '2024-03-05T00:00:00.000Z', createdAt: '2024-03-05T00:00:00.000Z'
    });

    const expectedOrder = [createdId, 'PAYSEED1', 'PAYSEED2', 'PAYSEED3', 'PAYSEED4'];

    for (const paramName of ['pageSize', 'limit']) {
      const { ids, pageLengths, pagesFetched } = await fetchAllPages({ paramName, pageSize: 2 });
      expect(pagesFetched).toBe(3);
      expect(pageLengths).toEqual([2, 2, 1]);
      expect(ids).toEqual(expectedOrder);
      expect(ids.filter((id) => id === createdId)).toHaveLength(1);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).not.toContain('PAYOTHEROWNED');
    }

    // An oversized pageSize is capped at the server max of 100, not honoured raw.
    const capped = await api.get('/api/payments?page=1&pageSize=200', { token: studentToken });
    expect(capped.status).toBe(200);
    expect(capped.body.pagination.limit).toBe(100);
    expect(capped.body.pagination.total).toBe(5);
  });

  test('stats: totals match seeded own payments only (completed paid, pending counted, categories summed)', async () => {
    seedPayment('PAYSTAT1', { amount: 1000, status: 'completed', category: 'Semester Fee' });
    seedPayment('PAYSTAT2', { amount: 2500.5, status: 'completed', category: 'Exam Fee' });
    seedPayment('PAYSTAT3', { amount: 500, status: 'pending', category: 'Semester Fee' });
    seedPayment('PAYSTAT4', { amount: 300, status: 'failed', category: 'Exam Fee' });
    seedPayment('PAYSTAT5', { amount: '700', status: 'completed', category: 'Lab Fee' });
    seedPayment('PAYSTATOTHER', { userId: 'STU2', amount: 999999, status: 'completed', category: 'Semester Fee' });

    const res = await api.get('/api/payments/stats', { token: studentToken });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      // Only completed amounts are paid (legacy string amounts coerce);
      // every own record counts in totalPayments; category sums ignore status.
      totalPaid: 4200.5,
      totalPayments: 5,
      pendingPayments: 1,
      categoryBreakdown: { 'Semester Fee': 1500, 'Exam Fee': 2800.5, 'Lab Fee': 700 }
    });

    const other = await api.get('/api/payments/stats', { token: student2Token });
    expect(other.status).toBe(200);
    expect(other.body.data).toMatchObject({ totalPaid: 999999, totalPayments: 1, pendingPayments: 0 });
  });

  test('detail: own payment is 200 with the stored record only (spoofed userId/status/extra fields have no effect)', async () => {
    const created = await pay({ userId: 'STU2', status: 'completed', role: 'admin', transactionId: 'SPOOFED', evilSpoof: 'x' });
    expect(created.status).toBe(200);
    expect(created.body.data.status).toBe('pending');
    const paymentId = created.body.data.paymentId;

    const res = await api.get(`/api/payments/${paymentId}`, { token: studentToken });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.pagination).toBeUndefined();
    expect(res.body.data).toMatchObject({
      paymentId, userId: 'STU1', status: 'pending', amount: 5000,
      semester: 'Semester 5', category: 'Semester Fee'
    });
    expect(typeof res.body.data.semester).toBe('string');
    expect(res.body.data.transactionId).not.toBe('SPOOFED');
    expect(res.body.data.role).toBeUndefined();
    expect(res.body.data.evilSpoof).toBeUndefined();
    // Slim in the sense that matters: exactly the stored record's keys.
    expect(Object.keys(res.body.data).sort()).toEqual(Object.keys(firebase.__read('payments', paymentId)).sort());
  });

  test('detail: another student gets 403 (even with a spoofed userId query), a missing id gets 404', async () => {
    const created = await pay();
    expect(created.status).toBe(200);
    const paymentId = created.body.data.paymentId;

    const asOther = await api.get(`/api/payments/${paymentId}`, { token: student2Token });
    expect(asOther.status).toBe(403);
    expect(asOther.body).toMatchObject({ success: false, error: 'Unauthorized access to payment' });

    const spoofedQuery = await api.get(`/api/payments/${paymentId}?userId=STU1`, { token: student2Token });
    expect(spoofedQuery.status).toBe(403);

    const missing = await api.get('/api/payments/PAYDOESNOTEXIST999', { token: studentToken });
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ success: false, error: 'Payment not found' });
    expect((await api.get('/api/payments/PAYDOESNOTEXIST999', { token: student2Token })).status).toBe(404);
  });

  test('receipt: own download is a PDF with private/no-store caching and the exact receipt filename', async () => {
    const created = await pay();
    expect(created.status).toBe(200);
    const paymentId = created.body.data.paymentId;

    const res = await api.get(`/api/payments/${paymentId}/receipt`, { token: studentToken });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="receipt-${paymentId}.pdf"`);
    expect(Buffer.from(res.text.slice(0, 5), 'latin1').toString('latin1')).toBe('%PDF-');
    expect(res.text.length).toBeGreaterThan(500);
  });

  test('receipt: a payment id carrying header-injection characters is sanitised in Content-Disposition', async () => {
    const weirdId = 'PAY";INJECTED';
    seedPayment(weirdId, { status: 'completed', amount: 42 });

    const res = await api.get(`/api/payments/${encodeURIComponent(weirdId)}/receipt`, { token: studentToken });
    expect(res.status).toBe(200);
    expect(res.text.slice(0, 4)).toBe('%PDF');
    expect(res.headers['content-disposition']).toBe('attachment; filename="receipt-PAYINJECTED.pdf"');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="[A-Za-z0-9._-]+"$/);
    expect(res.headers['content-disposition']).not.toContain('";');
    expect(res.headers['content-disposition']).not.toMatch(/[\r\n]/);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  test('receipt: another student gets the actual 403, a missing id the actual 404', async () => {
    const created = await pay();
    expect(created.status).toBe(200);
    const paymentId = created.body.data.paymentId;

    const asOther = await api.get(`/api/payments/${paymentId}/receipt`, { token: student2Token });
    expect(asOther.status).toBe(403);
    expect(asOther.body).toMatchObject({ success: false, error: 'Unauthorized access to payment' });
    expect(asOther.text).not.toContain('%PDF');

    const missing = await api.get('/api/payments/PAYDOESNOTEXIST999/receipt', { token: studentToken });
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ success: false, error: 'Payment not found' });
  });

  test('invalid amount "100abc" is 400 and stores nothing (a later valid submit still succeeds)', async () => {
    const res = await pay({ amount: '100abc' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(firebase.__all('payments')).toHaveLength(0);
    expect(firebase.__all('payment_claims')).toHaveLength(0);

    const valid = await pay({ amount: 100 });
    expect(valid.status).toBe(200);
    expect(firebase.__all('payments')).toHaveLength(1);
  });

  test('admin role pin: an admin-created payment is stored completed (actual server-derived behaviour)', async () => {
    const res = await api.post('/api/payments', {
      amount: 1234, semester: 'Semester 5', category: 'Admin Fee', paymentMethod: 'upi'
    }, { token: adminToken });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('completed');

    const paymentId = res.body.data.paymentId;
    expect(firebase.__read('payments', paymentId)).toMatchObject({
      userId: 'ADM1', status: 'completed', semester: 'Semester 5', category: 'Admin Fee'
    });
    expect(typeof firebase.__read('payments', paymentId).semester).toBe('string');

    const detail = await api.get(`/api/payments/${paymentId}`, { token: adminToken });
    expect(detail.status).toBe(200);
    expect(detail.body.data.status).toBe('completed');
    expect(detail.body.data.userId).toBe('ADM1');
  });
});
