/** @jest-environment node */

// Question-bank import validation, IST date handling, search failure status,
// and the smaller validation fixes of the second audit pass.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const searchService = require('../services/search.service');
const questionBankRouter = require('../routes/question-bank.routes');
const hostelRouter = require('../routes/hostel.routes');
const adminRouter = require('../routes/admin.routes');
const searchRouter = require('../routes/search.routes');
const pyqRouter = require('../routes/pyq.routes');
const teacherRouter = require('../routes/teacher.routes');
const assignmentRouter = require('../routes/assignment.routes');
const marksRouter = require('../routes/marks.routes');
const { todayInIst, istDateTimeToMs } = require('../utils/date.util');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

function csvUpload(csvText) {
  const boundary = '----iterboundary';
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="questions.csv"\r\n`
    + `Content-Type: text/csv\r\n\r\n${csvText}\r\n--${boundary}--\r\n`;
  return {
    rawBody: Buffer.from(body),
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
  };
}

describe('misc fixes', () => {
  let api;
  let tokens;

  beforeAll(() => {
    api = startHarness('/api/question-bank', questionBankRouter, {
      extraRoutes: [
        { path: '/api/hostel', router: hostelRouter },
        { path: '/api/admin', router: adminRouter },
        { path: '/api/search', router: searchRouter },
        { path: '/api/pyq', router: pyqRouter },
        { path: '/api/teacher', router: teacherRouter },
        { path: '/api/assignments', router: assignmentRouter },
        { path: '/api/marks', router: marksRouter }
      ]
    });
    tokens = {
      teacher: tokenFor(USERS.teacher),
      admin: tokenFor(USERS.admin),
      student: tokenFor(USERS.student)
    };
  });

  afterAll(() => api.close());

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    Object.values(USERS).forEach((user) => firebase.__seed('users', user.id, user));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  describe('question bank import', () => {
    test('valid rows are stored, invalid ones are rejected with their row number', async () => {
      const csv = [
        'subject_id,question_text,question_type,difficulty,marks',
        '101,Explain AVL rotations,short_answer,medium,5',
        'Maths,What is a limit?,mcq,easy,2',
        '102,Define entropy,foo,easy,2',
        '103,Prove it,essay,hard,-5',
        '104,Name a sorting algorithm,mcq,easy,1'
      ].join('\n');
      const { rawBody, headers } = csvUpload(csv);

      const res = await api.post('/api/question-bank/import', undefined, { token: tokens.teacher, rawBody, headers });

      expect(res.status).toBe(200);
      expect(res.body.data.inserted).toBe(2);
      expect(res.body.data.rejected.map((item) => item.row)).toEqual([3, 4, 5]);
      const stored = firebase.__all('question_bank');
      expect(stored.map((item) => item.subject_id).sort()).toEqual([101, 104]);
      expect(stored.every((item) => Number.isInteger(item.subject_id))).toBe(true);
    });

    test('a UTF-8 BOM in the file does not hide the first column', async () => {
      const { rawBody, headers } = csvUpload('﻿subject_id,question_text\n101,Define a graph');

      const res = await api.post('/api/question-bank/import', undefined, { token: tokens.teacher, rawBody, headers });

      expect(res.body.data.inserted).toBe(1);
    });
  });

  describe('India Standard Time dates', () => {
    test('todayInIst is ahead of UTC after 18:30 UTC', () => {
      const lateEveningUtc = Date.parse('2025-06-10T20:00:00.000Z'); // 01:30 IST on the 11th
      expect(todayInIst(0, lateEveningUtc)).toBe('2025-06-11');
      expect(todayInIst(7, lateEveningUtc)).toBe('2025-06-18');
      expect(todayInIst(0, Date.parse('2025-06-10T12:00:00.000Z'))).toBe('2025-06-10');
    });

    test('event date and time are read as IST, whatever zone the server runs in', () => {
      // 10:00 IST is 04:30 UTC.
      expect(istDateTimeToMs('2025-06-10', '10:00')).toBe(Date.parse('2025-06-10T04:30:00.000Z'));
      // Single-digit hours were silently dropped before ("T9:05:00" is not a date).
      expect(istDateTimeToMs('2025-06-10', '9:05')).toBe(Date.parse('2025-06-10T03:35:00.000Z'));
      // A date with no time is the start of that IST day.
      expect(istDateTimeToMs('2025-06-10')).toBe(Date.parse('2025-06-09T18:30:00.000Z'));
      // A full timestamp already says what it means.
      expect(istDateTimeToMs('2025-06-10T10:00:00.000Z', '09:00')).toBe(Date.parse('2025-06-10T10:00:00.000Z'));
      expect(istDateTimeToMs('', '10:00')).toBeNull();
      expect(istDateTimeToMs('not a date')).toBeNull();
    });

    test('the hostel menu serves the IST day, not the UTC day', async () => {
      // 20:00 UTC on the 10th is 01:30 IST on the 11th. Only Date is faked: timers
      // and the HTTP stack keep running normally.
      jest.useFakeTimers({
        now: Date.parse('2025-06-10T20:00:00.000Z'),
        doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval',
          'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance']
      });
      try {
        firebase.__seed('hostel_menu', 'ist-today', { date: '2025-06-11', meal_type: 'lunch', menu_items: 'Rice' });
        firebase.__seed('hostel_menu', 'utc-today', { date: '2025-06-10', meal_type: 'lunch', menu_items: 'Old' });

        const res = await api.get('/api/hostel/menu');

        expect(res.body.data.map((item) => item.menu_items)).toEqual(['Rice']);
      } finally {
        jest.useRealTimers();
      }
    });

    test('an activity-log day filter covers that IST day', async () => {
      const log = (id, createdAt) => firebase.__seed('activity_log', id, { action: 'x', created_at: createdAt, summary: id });
      log('before', '2025-11-03T18:00:00.000Z'); // 23:30 IST on the 3rd
      log('early', '2025-11-03T20:00:00.000Z'); // 01:30 IST on the 4th
      log('late', '2025-11-04T18:00:00.000Z'); // 23:30 IST on the 4th
      log('after', '2025-11-04T19:00:00.000Z'); // 00:30 IST on the 5th

      const res = await api.get('/api/admin/activity-log?from=2025-11-04&to=2025-11-04', { token: tokens.admin });

      expect(res.status).toBe(200);
      const found = (res.body.data.logs || res.body.data).map((item) => item.summary).sort();
      expect(found).toEqual(['early', 'late']);
    });
  });

  describe('search failures', () => {
    test('are reported as a 500, not a 200 with success:false', async () => {
      jest.spyOn(searchService, 'globalSearch').mockResolvedValue({ success: false, error: 'Internal server error', results: [] });

      const res = await api.get('/api/search?q=exam', { token: tokens.student });

      expect(res.status).toBe(500);
    });
  });

  describe('PYQ paging', () => {
    test.each([['limit=0'], ['limit=-5'], ['page=-3']])('%s is clamped instead of producing nonsense', async (queryString) => {
      firebase.__seed('pyq_papers', 'p1', { subject: 'Maths', exam_type: 'end', year: 2024 });

      const res = await api.get(`/api/pyq/papers?${queryString}`, { token: tokens.student });

      expect(res.status).toBe(200);
      expect(res.body.pagination.page).toBeGreaterThanOrEqual(1);
      expect(res.body.pagination.limit).toBeGreaterThanOrEqual(1);
      expect(Number.isFinite(res.body.pagination.totalPages)).toBe(true);
    });
  });

  describe('POST /teacher/rubrics', () => {
    test.each([
      ['null criterion', { name: 'R', criteria: [null] }],
      ['missing name', { criteria: [] }],
      ['levels not a list', { name: 'R', criteria: [{ levels: 'x' }] }]
    ])('rejects %s with a 400 instead of a 500', async (_label, body) => {
      const res = await api.post('/api/teacher/rubrics', body, { token: tokens.teacher });

      expect(res.status).toBe(400);
    });

    test('still accepts a well-formed rubric', async () => {
      const res = await api.post('/api/teacher/rubrics', {
        name: 'Essay rubric', criteria: [{ name: 'Clarity', levels: [{ points: 2 }, { points: 5 }] }]
      }, { token: tokens.teacher });

      expect(res.status).toBe(200);
      expect(firebase.__read('rubrics', res.body.rubricId).total_points).toBe(5);
    });
  });

  describe('assignment answer keys and auto-grading', () => {
    const makeAssignment = () => {
      firebase.__seed('assignments', 'AG1', {
        title: 'Quiz', department: 'CSE', year: 3, subject: 'Physics', total_marks: 4, is_active: true,
        deadline: new Date(Date.now() + 86400000).toISOString(), created_by: 'TCH1'
      });
      return 'AG1';
    };

    test('an answer key entry without a correctAnswer is rejected', async () => {
      const id = makeAssignment();
      const res = await api.post(`/api/assignments/${id}/answer-key`, {
        answerKey: [{ questionId: 'q1', correctAnswer: 'A', points: 2 }, { questionId: 'q2', points: 2 }]
      }, { token: tokens.teacher });

      expect(res.status).toBe(400);
      expect(firebase.__read('assignment_answer_keys', id)).toBeUndefined();
    });

    test('a written submission with no per-question answers is left for the teacher, not graded 0', async () => {
      const id = makeAssignment();
      await api.post(`/api/assignments/${id}/answer-key`, {
        answerKey: [{ questionId: 'q1', correctAnswer: 'A', points: 2 }]
      }, { token: tokens.teacher });
      firebase.__seed('assignment_submissions', 'written', {
        assignment_id: id, student_id: 'STU1', submission_text: 'my essay', status: 'submitted'
      });

      const res = await api.post(`/api/assignments/${id}/auto-grade`, {}, { token: tokens.teacher });

      expect(res.body.data).toMatchObject({ graded: 0, skippedNoAnswers: 1 });
      expect(firebase.__read('assignment_submissions', 'written').status).toBe('submitted');
    });
  });

  describe('marks upload', () => {
    test('subject and exam type are trimmed so " Maths" cannot duplicate "Maths"', async () => {
      const body = (subject) => ({ student_id: 'STU1', subject, exam_type: 'mid', marks_obtained: 40, total_marks: 50, exam_date: '2025-02-01' });

      expect((await api.post('/api/marks/upload', body(' Maths '), { token: tokens.teacher })).status).toBe(200);
      expect((await api.post('/api/marks/upload', body('Maths'), { token: tokens.teacher })).status).toBe(409);
      expect(firebase.__all('marks').map((row) => row.subject)).toEqual(['Maths']);
    });
  });

  describe('event registration timing', () => {
    const { registerForEvent } = require('../services/event-registration.service');
    const NOW = Date.parse('2025-06-10T12:00:00.000Z'); // 17:30 IST

    test('a finished event no longer accepts registrations', async () => {
      firebase.__seed('events', 'past', { title: 'Old fest', event_date: '2025-06-01', event_time: '10:00', is_active: true, registration_count: 0 });

      const result = await registerForEvent('past', 'STU1', NOW);

      expect(result.status).toBe('closed');
      expect(firebase.__read('events', 'past').registration_count).toBe(0);
      expect(firebase.__all('event_registrations')).toHaveLength(0);
    });

    test('an event later today (IST) is open, and so is a date-only event on its own day', async () => {
      firebase.__seed('events', 'tonight', { title: 'Tonight', event_date: '2025-06-10', event_time: '19:00', is_active: true, registration_count: 0 });
      firebase.__seed('events', 'allday', { title: 'All day', event_date: '2025-06-10', is_active: true, registration_count: 0 });

      expect((await registerForEvent('tonight', 'STU1', NOW)).status).toBe('registered');
      expect((await registerForEvent('allday', 'STU1', NOW)).status).toBe('registered');
    });

    test('an event that started earlier today (IST) is closed', async () => {
      firebase.__seed('events', 'morning', { title: 'Morning', event_date: '2025-06-10', event_time: '09:00', is_active: true, registration_count: 0 });

      expect((await registerForEvent('morning', 'STU1', NOW)).status).toBe('closed');
    });
  });
});

