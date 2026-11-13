/** @jest-environment node */

// "One row per natural key" must hold when the same request arrives twice at once
// (double-click, two teachers). A find-then-create check alone lets both through.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const attendanceRouter = require('../routes/attendance.routes');
const marksRouter = require('../routes/marks.routes');
const assignmentRouter = require('../routes/assignment.routes');
const { compositeDocId } = require('../utils/doc-id.util');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

const today = () => new Date().toISOString().slice(0, 10);

describe('concurrent duplicate requests', () => {
  let attendanceApi;
  let marksApi;
  let assignmentApi;
  let teacher;
  let student;

  beforeAll(() => {
    attendanceApi = startHarness('/api/attendance', attendanceRouter);
    marksApi = startHarness('/api/marks', marksRouter);
    assignmentApi = startHarness('/api/assignments', assignmentRouter);
    teacher = tokenFor(USERS.teacher);
    student = tokenFor(USERS.student);
  });

  afterAll(async () => {
    await attendanceApi.close();
    await marksApi.close();
    await assignmentApi.close();
  });

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    Object.values(USERS).forEach((user) => firebase.__seed('users', user.id, user));
    // Stale reads: both requests look before either one writes.
    firebase.__setLatency(15);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    firebase.__setLatency(0);
    jest.restoreAllMocks();
  });

  test('marking the same student, subject and date twice at once stores one attendance row', async () => {
    const body = { student_id: 'STU1', subject: 'Data Structures / Lab', date: today(), status: 'present' };

    const results = await Promise.all([
      attendanceApi.post('/api/attendance/mark', body, { token: teacher }),
      attendanceApi.post('/api/attendance/mark', { ...body, status: 'late' }, { token: teacher })
    ]);

    expect(results.map((res) => res.status)).toEqual([200, 200]);
    const rows = firebase.__all('attendance').filter((row) => row.student_id === 'STU1');
    expect(rows).toHaveLength(1);
  });

  test('uploading the same marks twice at once creates one record and a 409 for the loser', async () => {
    const body = { student_id: 'STU1', subject: 'Maths', exam_type: 'mid', marks_obtained: 40, total_marks: 50, exam_date: today() };

    const results = await Promise.all([
      marksApi.post('/api/marks/upload', body, { token: teacher }),
      marksApi.post('/api/marks/upload', body, { token: teacher })
    ]);

    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(firebase.__all('marks')).toHaveLength(1);
  });

  test('submitting an assignment twice at once keeps a single submission', async () => {
    firebase.__seed('assignments', 'A1', {
      title: 'Lab', department: 'CSE', year: 3, subject: 'Physics', total_marks: 10, is_active: true,
      deadline: new Date(Date.now() + 86400000).toISOString(), created_by: 'TCH1'
    });

    const results = await Promise.all([
      assignmentApi.post('/api/assignments/A1/submit', { submission_text: 'first' }, { token: student }),
      assignmentApi.post('/api/assignments/A1/submit', { submission_text: 'second' }, { token: student })
    ]);

    expect(results.map((res) => res.status)).toEqual([200, 200]);
    expect(firebase.__all('assignment_submissions')).toHaveLength(1);
  });

  test('compositeDocId is stable, path-safe and distinguishes its parts', () => {
    const id = compositeDocId('att', 'STU1', 'Data Structures / Lab', '2025-01-01');

    expect(id).toBe(compositeDocId('att', 'STU1', 'Data Structures / Lab', '2025-01-01'));
    expect(id).not.toContain('/');
    expect(id).not.toBe(compositeDocId('att', 'STU1', 'Data Structures / Lab', '2025-01-02'));
    // ('ab','c') and ('a','bc') must not collide.
    expect(compositeDocId('x', 'ab', 'c')).not.toBe(compositeDocId('x', 'a', 'bc'));
  });
});
