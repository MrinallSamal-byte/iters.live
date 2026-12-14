/** @jest-environment node */

/**
 * Batch-3 adversarial minors for POST /api/ai/attendance-question
 * (verify-batch3-adversarial.md item 4):
 *
 *  - bounded counts: attended/held must be safe integers in
 *    [0, 100000]; 1e308 / Infinity / >MAX are 400s, never an answer
 *    string containing "Infinity"
 *  - strict integer parsing: "5.0" / "0x10" / "5e3" (and friends) must
 *    not pass as integers via Number() coercion; only plain decimal
 *    digit strings (/^-?\d+$/) or actual integer numbers do
 *  - held=0 aligned with attendance-planner.service (planAttendance):
 *    status 'no-classes-held', neededToAttend/recoverNeeded 1 — with
 *    the legacy field names (percentage, below) kept working
 *  - targetPercent likewise strict (plain decimal strings only) and
 *    bounded to 1..100, fractional targets still allowed
 */

jest.mock('@google/generative-ai', () => {
  const generateContent = jest.fn();
  const getGenerativeModel = jest.fn(() => ({ generateContent }));
  const GoogleGenerativeAI = jest.fn(() => ({ getGenerativeModel }));
  return { GoogleGenerativeAI, __generateContent: generateContent, __getGenerativeModel: getGenerativeModel };
});

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const router = require('../routes/ai.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');
const { planAttendance } = require('../services/attendance-planner.service');

const MAX = 100000;

describe('POST /api/ai/attendance-question adversarial minors', () => {
  let api;
  let token;

  beforeAll(() => {
    firebase.__reset();
    firebase.__seed('users', USERS.student.id, USERS.student);
    api = startHarness('/api/ai', router);
    token = tokenFor(USERS.student);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterAll(async () => {
    await api.close();
    jest.restoreAllMocks();
  });

  const ask = (body) => api.post('/api/ai/attendance-question', body, { token });
  const askRaw = (raw) => api.upload('/api/ai/attendance-question', Buffer.from(raw), {}, { token });

  describe('bounded counts (0..100000, safe integers)', () => {
    test('counts exactly at the cap are accepted and stay finite', async () => {
      const res = await ask({ attended: MAX, held: MAX });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      const d = res.body.data;
      expect(d.attended).toBe(MAX);
      expect(d.held).toBe(MAX);
      expect(d.percentage).toBe(100);
      expect(Number.isFinite(d.canMiss)).toBe(true);
      expect(d.canMiss).toBe(33333);
      expect(d.answer).not.toContain('Infinity');
      expect(d.answer).not.toContain('null');
    });

    test('counts above the cap are 400, whichever counter overflows', async () => {
      for (const body of [
        { attended: MAX + 1, held: MAX + 1 },
        { attended: 0, held: MAX + 1 },
        { attended: MAX + 1, held: MAX + 1, targetPercent: 80 }
      ]) {
        const res = await ask(body);
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/up to 100000/);
      }
    });

    test('1e308 counters are 400, not an "Infinity" answer', async () => {
      const res = await ask({ attended: 1e308, held: 1e308, targetPercent: 1 });

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/non-negative integer up to 100000/);
      expect(JSON.stringify(res.body)).not.toContain('Infinity');
    });

    test('Infinity over the wire (1e999) is 400 for counts and target', async () => {
      const counts = await askRaw('{"attended":1e999,"held":10}');
      expect(counts.status).toBe(400);
      expect(counts.body.message).toMatch(/non-negative integer up to 100000/);

      const target = await askRaw('{"attended":3,"held":4,"targetPercent":1e999}');
      expect(target.status).toBe(400);
      expect(target.body.message).toMatch(/targetPercent must be a number between 1 and 100/);
    });
  });

  describe('strict integer parsing for attended/held', () => {
    test('coercive numeric strings are 400 even when the coerced value would be in bounds', async () => {
      // held=10000 keeps every coerced value <= held, so only strict
      // parsing (not the attended>held check) can reject these.
      const badAttended = ['5.0', '0x10', '5e3', '+5', ' 5', '5 ', '5.5', 'five', '0b101', '1_000'];
      for (const attended of badAttended) {
        const res = await ask({ attended, held: 10000 });
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/attended must be a non-negative integer up to 100000/);
      }
    });

    test('coercive numeric strings for held are likewise 400', async () => {
      for (const held of ['10.0', '0x10', '1e1', ' 10']) {
        const res = await ask({ attended: 5, held });
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/held must be a non-negative integer up to 100000/);
      }
    });

    test('plain digit strings are accepted as integers', async () => {
      const res = await ask({ attended: '9', held: '10', targetPercent: '80' });

      expect(res.status).toBe(200);
      expect(res.body.data.attended).toBe(9);
      expect(res.body.data.held).toBe(10);
      expect(res.body.data.canMiss).toBe(1);
    });

    test('negative / fractional / non-scalar counts are 400', async () => {
      const badBodies = [
        { attended: -1, held: 4 },
        { attended: '-1', held: 4 },
        { attended: 3, held: -4 },
        { attended: 1.5, held: 4 },
        { attended: 3, held: 4.5 },
        { attended: true, held: 4 },
        { attended: [3], held: 4 },
        { attended: { value: 3 }, held: 4 },
        { attended: null, held: 4 },
        { held: 4 },
        { attended: 3 },
        { attended: '', held: 4 }
      ];
      for (const body of badBodies) {
        const res = await ask(body);
        expect(res.status).toBe(400);
      }
    });
  });

  describe('held=0 aligned with attendance-planner.service', () => {
    test('held=0 returns planner semantics with legacy fields intact', async () => {
      const res = await ask({ attended: 0, held: 0, targetPercent: 75 });

      expect(res.status).toBe(200);
      const d = res.body.data;
      // Planner vocabulary.
      expect(d.status).toBe('no-classes-held');
      expect(d.neededToAttend).toBe(1);
      expect(planAttendance({ attended: 0, held: 0 }, 75).neededToAttend).toBe(1);
      expect(d.skippable).toBe(0);
      expect(d.meetsTarget).toBe(false);
      expect(d.belowTarget).toBe(false);
      expect(d.percent).toBe(0);
      expect(d.percentExact).toBeNull();
      // Legacy route vocabulary, now consistent with the planner aliases.
      expect(d.recoverNeeded).toBe(1);
      expect(d.canMiss).toBe(0);
      expect(d.below).toBe(false);
      expect(d.percentage).toBe(0);
      // Friendly text: keeps the old prefix, adds the next-class guidance.
      expect(d.answer).toMatch(/No classes held yet, so there is no attendance to plan from/);
      expect(d.answer).toMatch(/Attend the next class to get to 100%/);
    });

    test('held=0 at a 100% target still needs exactly the next class', async () => {
      const res = await ask({ attended: 0, held: 0, targetPercent: 100 });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('no-classes-held');
      expect(res.body.data.neededToAttend).toBe(1);
      expect(res.body.data.recoverNeeded).toBe(1);
    });

    test('route numbers match planAttendance field-for-field across cases', async () => {
      const cases = [
        { attended: 0, held: 0, targetPercent: 75 },
        { attended: 0, held: 1, targetPercent: 80 },
        { attended: 9, held: 10, targetPercent: 80 },
        { attended: 8, held: 10, targetPercent: 80 },
        { attended: 3, held: 4, targetPercent: 75 },
        { attended: 9, held: 10, targetPercent: 100 },
        { attended: 6, held: 10, targetPercent: 75 },
        { attended: MAX, held: MAX, targetPercent: 75 }
      ];

      for (const body of cases) {
        const plan = planAttendance({ attended: body.attended, held: body.held }, body.targetPercent);
        const res = await ask(body);

        expect(res.status).toBe(200);
        const d = res.body.data;
        expect(d.status).toBe(plan.status);
        expect(d.neededToAttend).toBe(plan.neededToAttend);
        expect(d.recoverNeeded).toBe(plan.recoverNeeded);
        expect(d.skippable).toBe(plan.skippable);
        expect(d.canMiss).toBe(plan.canMiss);
        expect(d.percent).toBe(plan.percent);
        expect(d.percentage).toBe(plan.percent);
        expect(d.percentExact).toBe(plan.percentExact);
        expect(d.meetsTarget).toBe(plan.meetsTarget);
        expect(d.belowTarget).toBe(plan.belowTarget);
        expect(d.below).toBe(plan.belowTarget);
        expect(d.targetPercent).toBe(plan.targetPercent);
        expect(typeof d.answer).toBe('string');
        expect(d.answer.length).toBeGreaterThan(0);
      }
    });
  });

  describe('strict/bounded targetPercent', () => {
    test('numeric and plain-decimal-string targets in 1..100 are accepted (fractional ok)', async () => {
      const accepted = [
        [{ attended: 3, held: 4, targetPercent: 75.5 }, 75.5],
        [{ attended: 3, held: 4, targetPercent: '75.5' }, 75.5],
        [{ attended: 3, held: 4, targetPercent: '80' }, 80],
        [{ attended: 3, held: 4, targetPercent: '75.0' }, 75],
        [{ attended: 3, held: 4, targetPercent: 1 }, 1],
        [{ attended: 3, held: 4, targetPercent: 100 }, 100]
      ];
      for (const [body, expected] of accepted) {
        const res = await ask(body);
        expect(res.status).toBe(200);
        expect(res.body.data.targetPercent).toBe(expected);
      }
    });

    test('absent, null and empty targetPercent still default to 75', async () => {
      for (const body of [
        { attended: 3, held: 4 },
        { attended: 3, held: 4, targetPercent: null },
        { attended: 3, held: 4, targetPercent: '' }
      ]) {
        const res = await ask(body);
        expect(res.status).toBe(200);
        expect(res.body.data.targetPercent).toBe(75);
      }
    });

    test('coercive, non-finite and out-of-range targets are 400', async () => {
      const badTargets = [
        0, 101, -5, 0.5, '0', '100.5', '-5',
        '0x4b', '7.5e1', 'Infinity', ' 75', '75 ', '+75', '75.', '.5', 'soon',
        true, [75], { value: 75 }
      ];
      for (const targetPercent of badTargets) {
        const res = await ask({ attended: 3, held: 4, targetPercent });
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/targetPercent must be a number between 1 and 100/);
      }
    });
  });
});
