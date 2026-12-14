/** @jest-environment node */

// Verify payment, ai, and profile endpoints do not crash with 500 when Firebase Admin SDK is uninitialized
jest.mock('../database/firebase', () => ({
  db: new Proxy({}, {
    get() {
      throw new Error('Firebase Admin SDK is not initialized');
    }
  }),
  admin: null,
  realtimeDb: null,
  isFirebaseAdminReady: false,
  isRealtimeDbReady: false
}));

const paymentRouter = require('../routes/payment.routes');
const aiRouter = require('../routes/ai.routes');
const profileRouter = require('../routes/profile.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

describe('non-Firebase fallback behaviour', () => {
  let payApi;
  let aiApi;
  let profApi;
  let studentToken;

  beforeAll(() => {
    payApi = startHarness('/api/payments', paymentRouter);
    aiApi = startHarness('/api/ai', aiRouter);
    profApi = startHarness('/api', profileRouter);
    studentToken = tokenFor(USERS.student);
  });

  afterAll(async () => {
    await Promise.all([payApi.close(), aiApi.close(), profApi.close()]);
  });

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('payment GET history and stats return 200 empty data instead of 500 without Firebase', async () => {
    const history = await payApi.get('/api/payments', { token: studentToken });
    expect(history.status).toBe(200);
    expect(history.body.success).toBe(true);
    expect(history.body.data).toEqual([]);

    const stats = await payApi.get('/api/payments/stats', { token: studentToken });
    expect(stats.status).toBe(200);
    expect(stats.body.success).toBe(true);
    expect(stats.body.data).toEqual({
      totalPaid: 0,
      totalPayments: 0,
      pendingPayments: 0,
      categoryBreakdown: {}
    });
  });

  test('payment POST returns honest 503 when Firebase persistence is unavailable', async () => {
    const create = await payApi.post('/api/payments', {
      amount: 5000,
      semester: '5',
      category: 'Tuition Fee',
      paymentMethod: 'upi'
    }, { token: studentToken });

    expect(create.status).toBe(503);
    expect(create.body.success).toBe(false);
  });

  test('AI endpoints return 200 predictions/plans/recommendations without crashing when Firebase is unavailable', async () => {
    const pred = await aiApi.post('/api/ai/predict-performance', { studyHours: 4 }, { token: studentToken });
    expect(pred.status).toBe(200);
    expect(pred.body.success).toBe(true);
    expect(pred.body.prediction).toBeDefined();

    const tutor = await aiApi.post('/api/ai/tutor-recommendations', { learningStyle: 'visual' }, { token: studentToken });
    expect(tutor.status).toBe(200);
    expect(tutor.body.success).toBe(true);
    expect(tutor.body.recommendations).toBeDefined();

    const plan = await aiApi.post('/api/ai/study-plan', { preferences: { studyHours: 4 } }, { token: studentToken });
    expect(plan.status).toBe(200);
    expect(plan.body.success).toBe(true);
    expect(plan.body.studyPlan).toBeDefined();
  });

  test('profile update returns 503 instead of 500 when Firebase persistence is unavailable', async () => {
    const upd = await profApi.put('/api/users/me', { phone: '9876543210' }, { token: studentToken });
    expect(upd.status).toBe(503);
    expect(upd.body.success).toBe(false);
  });
});
