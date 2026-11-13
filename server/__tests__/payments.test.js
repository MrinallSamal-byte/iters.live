/** @jest-environment node */

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const paymentRouter = require('../routes/payment.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

describe('payments', () => {
  let api;
  let student;

  beforeAll(() => {
    api = startHarness('/api/payments', paymentRouter);
    student = tokenFor(USERS.student);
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

  const pay = (overrides = {}) => api.post('/api/payments', {
    amount: 5000, semester: '5', category: 'Semester Fee', paymentMethod: 'upi', ...overrides
  }, { token: student });

  test('a student payment is recorded as pending (nothing confirms it)', async () => {
    const res = await pay();

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('pending');
  });

  test('the same payment submitted again straight away is refused instead of recorded twice', async () => {
    expect((await pay()).status).toBe(200);

    const repeat = await pay();

    expect(repeat.status).toBe(409);
    expect(repeat.body.code).toBe('DUPLICATE_PAYMENT');
    expect(firebase.__all('payments')).toHaveLength(1);
  });

  test('a different amount or category is a different payment', async () => {
    expect((await pay()).status).toBe(200);
    expect((await pay({ amount: 6000 })).status).toBe(200);
    expect((await pay({ category: 'Hostel Fee' })).status).toBe(200);
    expect(firebase.__all('payments')).toHaveLength(3);
  });

  test('the same payment long after the first is allowed', async () => {
    firebase.__seed('payments', 'OLD', {
      paymentId: 'OLD', userId: 'STU1', category: 'Semester Fee', amount: 5000, status: 'pending',
      createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString()
    });

    expect((await pay()).status).toBe(200);
  });

  test('another student\'s identical payment is not a duplicate', async () => {
    expect((await pay()).status).toBe(200);

    const other = await api.post('/api/payments', {
      amount: 5000, semester: '5', category: 'Semester Fee', paymentMethod: 'upi'
    }, { token: tokenFor(USERS.student2) });

    expect(other.status).toBe(200);
  });
});
