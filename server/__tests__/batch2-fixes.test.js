/** @jest-environment node */

// Regression tests for the server data-correctness fixes of the second audit pass.

// The AI service reads provider keys when it is first required: make sure a local
// .env cannot turn a "no provider" test into a real network call.
process.env.OPENROUTER_API_KEY = '';
process.env.GEMINI_API_KEY = '';

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const notificationService = require('../services/notification.service');
const reminders = require('../services/assignment-reminders.service');
const searchService = require('../services/search.service');
const aiService = require('../services/ai.service');
const assignmentRouter = require('../routes/assignment.routes');
const aiRouter = require('../routes/ai.routes');
const analyticsRouter = require('../routes/analytics.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2025-06-10T12:00:00.000Z');
const at = (hours) => new Date(NOW + hours * HOUR).toISOString();

describe('batch 2 fixes', () => {
  let api;
  let aiApi;
  let analyticsApi;

  beforeAll(() => {
    api = startHarness('/api/assignments', assignmentRouter);
    aiApi = startHarness('/api/ai', aiRouter);
    analyticsApi = startHarness('/api/analytics', analyticsRouter);
  });

  afterAll(async () => {
    await api.close();
    await aiApi.close();
    await analyticsApi.close();
  });

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    Object.values(USERS).forEach((user) => firebase.__seed('users', user.id, user));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.CRON_SECRET;
    jest.restoreAllMocks();
  });

  describe('assignment statistics', () => {
    test('a closed assignment is not counted, matching the student assignment list', async () => {
      const base = { department: 'CSE', year: 3, subject: 'Physics', total_marks: 10, deadline: at(48) };
      firebase.__seed('assignments', 'open1', { ...base, title: 'Open', is_active: true });
      firebase.__seed('assignments', 'closed1', { ...base, title: 'Closed', is_active: false });

      const res = await api.get('/api/assignments/statistics', { token: tokenFor(USERS.student) });

      expect(res.status).toBe(200);
      expect(res.body.data.overall.totalAssignments).toBe(1);
    });
  });

  describe('global search', () => {
    const seedAssignments = () => {
      firebase.__seed('assignments', 'mine', { title: 'Exam prep CSE', department: 'CSE', year: 3, is_active: true });
      firebase.__seed('assignments', 'other-dept', { title: 'Exam prep ECE', department: 'ECE', year: 3, is_active: true });
      firebase.__seed('assignments', 'other-year', { title: 'Exam prep year 1', department: 'CSE', year: 1, is_active: true });
      firebase.__seed('assignments', 'deleted', { title: 'Exam prep deleted', department: 'CSE', year: 3, is_active: false });
    };

    test('a student only finds active assignments of their own department and year', async () => {
      seedAssignments();
      const found = await searchService.globalSearch('exam prep', {
        userRole: 'student', department: 'CSE', year: 3, types: ['assignments'], userId: 'search-student'
      });

      expect(found.results.map((item) => item.id)).toEqual(['mine']);
    });

    test('staff still see every active assignment', async () => {
      seedAssignments();
      const found = await searchService.globalSearch('exam prep', {
        userRole: 'teacher', types: ['assignments'], userId: 'search-teacher'
      });

      expect(found.results.map((item) => item.id).sort()).toEqual(['mine', 'other-dept', 'other-year']);
    });
  });

  describe('assignment reminders', () => {
    beforeEach(() => {
      firebase.__seed('users', 'S1', { role: 'student', department: 'CSE', year: 3 });
      firebase.__seed('users', 'S2', { role: 'student', department: 'CSE', year: 3 });
      firebase.__seed('assignments', 'A1', { title: 'Lab 1', department: 'CSE', year: 3, deadline: at(10), is_active: true });
    });

    test('is not marked as sent when the notifications could not be stored, and is retried', async () => {
      const bulk = jest.spyOn(notificationService, 'createBulk')
        .mockResolvedValueOnce({ success: false, count: 0, error: 'write failed' });

      const failed = await reminders.runDueSoonReminders({ now: NOW });

      expect(failed.failed).toBe(1);
      expect(failed.notified).toBe(0);
      expect(firebase.__read('assignments', 'A1').reminder_sent_at).toBeUndefined();

      bulk.mockRestore();
      const retried = await reminders.runDueSoonReminders({ now: NOW });
      expect(retried.notified).toBeGreaterThan(0);
      expect(firebase.__read('assignments', 'A1').reminder_sent_at).toBeTruthy();
    });

    test('two runs started together notify each student once', async () => {
      await Promise.all([
        reminders.runDueSoonReminders({ now: NOW }),
        reminders.runDueSoonReminders({ now: NOW })
      ]);

      // (The shared USERS fixtures add two more CSE year-3 students.)
      const recipients = firebase.__all('notifications').map((item) => item.user_id);
      expect(recipients).toEqual(expect.arrayContaining(['S1', 'S2']));
      expect(new Set(recipients).size).toBe(recipients.length); // nobody notified twice
    });
  });

  describe('GET /reminders/run (Vercel Cron)', () => {
    test('is refused without the cron secret', async () => {
      process.env.CRON_SECRET = 'cron-secret-value';
      expect((await api.get('/api/assignments/reminders/run')).status).toBe(401);
      expect((await api.get('/api/assignments/reminders/run', { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
    });

    test('runs with the Bearer secret Vercel sends', async () => {
      process.env.CRON_SECRET = 'cron-secret-value';
      const res = await api.get('/api/assignments/reminders/run', { headers: { Authorization: 'Bearer cron-secret-value' } });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    test('is refused when no secret is configured at all', async () => {
      expect((await api.get('/api/assignments/reminders/run', { headers: { Authorization: 'Bearer ' } })).status).toBe(401);
    });
  });

  describe('AI service', () => {
    test('the fallback study plan copes with a student who has no subjects', () => {
      const plan = aiService.getFallbackStudyPlan({ subjects: [], preferences: {} });
      const text = JSON.stringify(plan);

      expect(text).not.toContain('undefined');
      expect(plan.weeks[0].days[0].sessions.length).toBeGreaterThan(0);
    });

    test('a missing assignment record does not cap a perfect student below the top band', async () => {
      const result = await aiService.predictExamPerformance({
        marks: [{ percentage: 100 }], attendance: [{ percentage: 100 }], assignments: {}, studyHours: 4, weakSubjects: []
      });

      expect(result.predictedScore ?? result.prediction?.predictedScore).toBeGreaterThanOrEqual(90);
    });

    test('a non-numeric study-hours value cannot produce a NaN prediction', async () => {
      const result = await aiService.predictExamPerformance({
        marks: [{ percentage: 80 }], attendance: [{ percentage: 90 }], assignments: { completed: 1, total: 1 }, studyHours: 'abc', weakSubjects: []
      });

      expect(Number.isNaN(result.predictedScore ?? result.prediction?.predictedScore)).toBe(false);
    });

    test('without any provider the chat call fails with a 503-style error instead of an apology string', async () => {
      await expect(aiService.answerQuestion('hello', '')).rejects.toMatchObject({
        code: 'AI_PROVIDER_UNAVAILABLE',
        statusCode: 503
      });
    });
  });

  describe('POST /ai/chat input validation', () => {
    test.each([
      ['an array context', { message: 'hi', context: ['x'.repeat(5000)] }],
      ['an object context', { message: 'hi', context: { a: 'x'.repeat(5000) } }]
    ])('%s is rejected, so the length cap cannot be bypassed', async (_label, body) => {
      const res = await aiApi.post('/api/ai/chat', body);

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/context must be text/i);
    });
  });

  describe('POST /ai/predict-performance', () => {
    test('rejects study hours that are not a sensible number', async () => {
      const token = tokenFor(USERS.student);
      for (const studyHours of ['abc', -2, 30]) {
        const res = await aiApi.post('/api/ai/predict-performance', { studyHours }, { token });
        expect(res.status).toBe(400);
      }
    });
  });

  describe('analytics class average', () => {
    const mark = (id, studentId, department, obtained) => firebase.__seed('marks', id, {
      student_id: studentId, department, subject: 'Maths', exam_type: 'mid', marks_obtained: obtained, total_marks: 100,
      exam_date: new Date().toISOString().slice(0, 10)
    });

    test('compares a student with their own department, not the whole institution', async () => {
      mark('m1', 'STU1', 'CSE', 80);
      mark('m2', 'STU2', 'CSE', 60);
      mark('m3', 'ECE9', 'ECE', 10);

      const comparison = await analyticsApi.get('/api/analytics/subject-comparison', { token: tokenFor(USERS.student) });
      expect(comparison.status).toBe(200);
      expect(comparison.body.data.subjects).toEqual(['Maths']);
      expect(comparison.body.data.studentScores).toEqual([80]);
      expect(comparison.body.data.classAverage).toEqual([70]);

      const trend = await analyticsApi.get('/api/analytics/performance-trend', { token: tokenFor(USERS.student) });
      expect(trend.status).toBe(200);
      expect(trend.body.data.classAverage).toEqual([70]);
    });
  });
});
