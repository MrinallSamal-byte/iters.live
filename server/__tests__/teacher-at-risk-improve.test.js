/** @jest-environment node */

// GET /api/teacher/at-risk — "Students need attention" (attendance-only v1).
// Deterministic per-student (present+late)/total for the teacher's own
// department, flagged strictly below the shared attendance threshold
// (75 by default), worst-first, capped at 50. Mirrors /stats scoping:
// teacher = own department, admin = all, dept-less teacher = empty+reason.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const teacherRouter = require('../routes/teacher.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');
const cacheService = require('../services/cache.service');

const ECE_STUDENT = {
  id: 'ECE1', registration_number: 'ECE1', name: 'Ece Student', email: 'ece1@iter.edu',
  role: 'student', department: 'ECE', is_active: true
};
const ECE_STALE_ROW = {
  id: 'ECE2', registration_number: 'ECE2', name: 'Stale Row', email: 'ece2@iter.edu',
  role: 'student', department: 'ECE', is_active: true
};
const NO_DEPT_TEACHER = {
  id: 'TCH9', registration_number: 'TCH9', name: 'No Dept', email: 't9@iter.edu',
  role: 'teacher', is_active: true
};

// Seed `total` attendance rows for a student, the first `present` of them
// attended (every 10th attended row is 'late', which counts as present).
// `department` is the denormalised field the real attendance writes stamp.
function seedAttendance(studentId, present, total, department) {
  for (let index = 0; index < total; index += 1) {
    const attended = index < present;
    firebase.__seed('attendance', `att-${studentId}-${index}`, {
      student_id: studentId,
      subject: 'Maths',
      date: '2025-01-01',
      status: !attended ? 'absent' : (index % 10 === 9 ? 'late' : 'present'),
      department
    });
  }
}

describe('GET /api/teacher/at-risk', () => {
  let api;
  let tokens;

  beforeAll(() => {
    api = startHarness('/api/teacher', teacherRouter);
    tokens = {
      teacher: tokenFor(USERS.teacher), // CSE
      admin: tokenFor(USERS.admin),
      student: tokenFor(USERS.student),
      noDept: tokenFor(NO_DEPT_TEACHER)
    };
  });

  afterAll(() => api.close());

  beforeEach(async () => {
    firebase.__reset();
    guard.clearLiveUserCache();
    // The endpoint is behind analyticsCacheMiddleware(300) keyed per
    // teacher+url, so each test must start from a cold cache.
    await cacheService.flush().catch(() => {});
    [...Object.values(USERS), ECE_STUDENT, ECE_STALE_ROW, NO_DEPT_TEACHER]
      .forEach((user) => firebase.__seed('users', user.id, user));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  test('flags only the teacher\'s own department: other-department and stale-row students are excluded', async () => {
    seedAttendance('STU1', 1, 4, 'CSE'); // 25% — flagged
    seedAttendance('ECE1', 0, 4, 'ECE'); // 0% but ECE — not this teacher's
    // An ECE student whose attendance rows carry a stale CSE department
    // stamp must still not leak into the CSE teacher's list.
    seedAttendance('ECE2', 0, 4, 'CSE');
    // STU2 (CSE) has no attendance rows at all -> no % -> not flagged.

    const res = await api.get('/api/teacher/at-risk', { token: tokens.teacher });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.threshold).toBe(75);
    expect(res.body.data).toEqual([{
      id: 'STU1', name: 'Asha Student', reg: 'STU1', attendancePercent: 25, present: 1, total: 4
    }]);
    expect(JSON.stringify(res.body)).not.toContain('ECE');
  });

  test('threshold boundary: exactly 75.0% is not flagged, 74.9% is', async () => {
    seedAttendance('STU1', 15, 20, 'CSE'); // 75.0% — at, not below, the requirement
    seedAttendance('STU2', 749, 1000, 'CSE'); // 74.9% — below

    const res = await api.get('/api/teacher/at-risk', { token: tokens.teacher });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([{
      id: 'STU2', name: 'Ravi Student', reg: 'STU2', attendancePercent: 74.9, present: 749, total: 1000
    }]);
  });

  test('late rows count as present (and a student at/above threshold yields an empty list)', async () => {
    // 2 present + 2 late + 1 absent = 4/5 = 80%. If 'late' were not counted
    // this would be 40% and flag the student.
    seedAttendance('STU1', 4, 5, 'CSE');

    const res = await api.get('/api/teacher/at-risk', { token: tokens.teacher });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: [], threshold: 75 });
  });

  test('a teacher with no department gets an empty list with a reason, not institution-wide data', async () => {
    seedAttendance('STU1', 0, 4, 'CSE');

    const res = await api.get('/api/teacher/at-risk', { token: tokens.noDept });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual([]);
    expect(res.body.threshold).toBe(75);
    expect(res.body.reason).toMatch(/no department/i);
    expect(JSON.stringify(res.body)).not.toContain('STU1');
  });

  test('students are refused (403)', async () => {
    seedAttendance('STU1', 0, 4, 'CSE');

    const res = await api.get('/api/teacher/at-risk', { token: tokens.student });

    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('Asha Student');
  });

  test('the threshold follows the stored attendance setting instead of a hard-coded 75', async () => {
    firebase.__seed('app_settings', 'mobile_parity', { settings: { attendanceThreshold: 60 } });
    seedAttendance('STU1', 7, 10, 'CSE'); // 70% — below 75 but above the stored 60

    const res = await api.get('/api/teacher/at-risk', { token: tokens.teacher });

    expect(res.status).toBe(200);
    expect(res.body.threshold).toBe(60);
    expect(res.body.data).toEqual([]);
  });

  test('an admin sees every department, worst-first (mirrors /stats scoping)', async () => {
    seedAttendance('STU1', 2, 4, 'CSE'); // 50%
    seedAttendance('ECE1', 1, 10, 'ECE'); // 10%

    const res = await api.get('/api/teacher/at-risk', { token: tokens.admin });

    expect(res.status).toBe(200);
    expect(res.body.data.map((row) => row.id)).toEqual(['ECE1', 'STU1']);
    expect(res.body.data.map((row) => row.attendancePercent)).toEqual([10, 50]);
  });

  test('results are capped at 50, worst-first', async () => {
    // 55 CSE students at 0%, 1%, ..., 54% (x/100): only the worst 50 return.
    for (let index = 0; index < 55; index += 1) {
      const id = `CAP${String(index).padStart(2, '0')}`;
      firebase.__seed('users', id, {
        id, registration_number: id, name: `Cap ${id}`, email: `${id}@iter.edu`,
        role: 'student', department: 'CSE', is_active: true
      });
      seedAttendance(id, index, 100, 'CSE');
    }

    const res = await api.get('/api/teacher/at-risk', { token: tokens.teacher });

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(50);
    expect(res.body.data[0]).toMatchObject({ id: 'CAP00', attendancePercent: 0, present: 0, total: 100 });
    expect(res.body.data[49]).toMatchObject({ id: 'CAP49', attendancePercent: 49, present: 49, total: 100 });
    const percents = res.body.data.map((row) => row.attendancePercent);
    expect(percents).toEqual([...percents].sort((left, right) => left - right));
    expect(JSON.stringify(res.body)).not.toContain('CAP50');
  });
});
