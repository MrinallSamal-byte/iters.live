/** @jest-environment node */

// PUT /question-bank/:id used to silently drop subject_id: the teacher edit
// form preserves/sends it, but the update allowlist never wrote it back.
// subject_id now follows the same rule as POST (positive whole number).

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const questionBankRouter = require('../routes/question-bank.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

describe('question bank PUT subject_id', () => {
  let api;
  let tokens;

  beforeAll(() => {
    api = startHarness('/api/question-bank', questionBankRouter);
    tokens = {
      teacher: tokenFor(USERS.teacher),
      admin: tokenFor(USERS.admin)
    };
  });

  afterAll(() => api.close());

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    Object.values(USERS).forEach((user) => firebase.__seed('users', user.id, user));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    firebase.__seed('question_bank', 'q1', {
      teacher_id: 'TCH1', subject_id: 1, question_text: 'What is 2+2?',
      question_type: 'mcq', difficulty: 'easy', marks: 2, options: ['3', '4'],
      correct_answer: '4', created_at: '2024-01-01T00:00:00.000Z'
    });
  });

  afterEach(() => jest.restoreAllMocks());

  test('PUT changes subject_id and it persists', async () => {
    const res = await api.put('/api/question-bank/q1', { subject_id: 42 }, { token: tokens.teacher });

    expect(res.status).toBe(200);
    expect(firebase.__read('question_bank', 'q1').subject_id).toBe(42);

    const fetched = await api.get('/api/question-bank/q1', { token: tokens.teacher });
    expect(fetched.body.data.subject_id).toBe(42);
  });

  test('PUT accepts a numeric-string subject_id (as POST does) and stores it as a number', async () => {
    const res = await api.put('/api/question-bank/q1', { subject_id: '7' }, { token: tokens.teacher });

    expect(res.status).toBe(200);
    expect(firebase.__read('question_bank', 'q1').subject_id).toBe(7);
  });

  test('PUT without subject_id leaves it unchanged', async () => {
    const res = await api.put('/api/question-bank/q1', { question_text: 'Edited?' }, { token: tokens.teacher });

    expect(res.status).toBe(200);
    const stored = firebase.__read('question_bank', 'q1');
    expect(stored.subject_id).toBe(1);
    expect(stored.question_text).toBe('Edited?');
  });

  test.each([
    ['a non-numeric string', 'abc'],
    ['zero', 0],
    ['a negative number', -1],
    ['a fraction', 2.5]
  ])('PUT rejects subject_id as %s, like POST', async (_label, subjectId) => {
    const res = await api.put('/api/question-bank/q1', { subject_id: subjectId }, { token: tokens.teacher });

    expect(res.status).toBe(400);
    expect(res.body.errors.some((error) => error.path === 'subject_id')).toBe(true);
    expect(firebase.__read('question_bank', 'q1').subject_id).toBe(1);
  });

  test('POST and PUT reject the same invalid subject_id the same way', async () => {
    const validQuestion = {
      question_text: 'New?', question_type: 'mcq', difficulty: 'easy'
    };

    const post = await api.post('/api/question-bank', { ...validQuestion, subject_id: 'abc' }, { token: tokens.teacher });
    expect(post.status).toBe(400);
    expect(post.body.errors.map((error) => error.path)).toContain('subject_id');

    const put = await api.put('/api/question-bank/q1', { subject_id: 'abc' }, { token: tokens.teacher });
    expect(put.status).toBe(400);
    expect(put.body.errors.map((error) => error.path)).toContain('subject_id');
    expect(firebase.__read('question_bank', 'q1').subject_id).toBe(1);
  });
});
