/** @jest-environment node */

// Teachers manage their own department's students; admins manage anyone.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const attendanceRouter = require('../routes/attendance.routes');
const marksRouter = require('../routes/marks.routes');
const assignmentRouter = require('../routes/assignment.routes');
const { scopeViolation } = require('../utils/teacher-scope.util');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

const today = () => new Date().toISOString().slice(0, 10);
const ECE_STUDENT = { id: 'ECE1', registration_number: 'ECE1', name: 'Other Dept', email: 'ece1@iter.edu', role: 'student', department: 'ECE', year: 3, section: 'A', is_active: true };
const NO_DEPT_TEACHER = { id: 'TCH9', registration_number: 'TCH9', name: 'No Dept', email: 't9@iter.edu', role: 'teacher', is_active: true };

describe('teacher department scope', () => {
  let attendance;
  let marks;
  let assignments;
  let tokens;

  beforeAll(() => {
    attendance = startHarness('/api/attendance', attendanceRouter);
    marks = startHarness('/api/marks', marksRouter);
    assignments = startHarness('/api/assignments', assignmentRouter);
    tokens = {
      teacher: tokenFor(USERS.teacher), // CSE
      admin: tokenFor(USERS.admin),
      noDept: tokenFor(NO_DEPT_TEACHER)
    };
  });

  afterAll(async () => {
    await attendance.close();
    await marks.close();
    await assignments.close();
  });

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    [...Object.values(USERS), ECE_STUDENT, NO_DEPT_TEACHER].forEach((user) => firebase.__seed('users', user.id, user));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  describe('scopeViolation', () => {
    test('allows admins, matching teachers; refuses other departments, missing departments and other roles', () => {
      expect(scopeViolation({ role: 'admin' }, 'ECE')).toBeNull();
      expect(scopeViolation({ role: 'teacher', department: 'CSE' }, 'CSE')).toBeNull();
      expect(scopeViolation({ role: 'teacher', department: 'CSE' }, 'ECE')).toMatchObject({ status: 403 });
      expect(scopeViolation({ role: 'teacher' }, 'CSE')).toMatchObject({ status: 403 });
      expect(scopeViolation({ role: 'teacher', department: 'CSE' }, undefined)).toMatchObject({ status: 403 });
      expect(scopeViolation({ role: 'student', department: 'CSE' }, 'CSE')).toMatchObject({ status: 403 });
    });
  });

  describe('attendance', () => {
    const mark = (studentId) => ({ student_id: studentId, subject: 'Maths', date: today(), status: 'present' });

    test('a teacher marks their own department\'s student', async () => {
      expect((await attendance.post('/api/attendance/mark', mark('STU1'), { token: tokens.teacher })).status).toBe(200);
    });

    test('a teacher cannot mark another department\'s student; an admin can', async () => {
      const refused = await attendance.post('/api/attendance/mark', mark('ECE1'), { token: tokens.teacher });
      expect(refused.status).toBe(403);
      expect(firebase.__all('attendance')).toHaveLength(0);

      expect((await attendance.post('/api/attendance/mark', mark('ECE1'), { token: tokens.admin })).status).toBe(200);
    });

    test('a teacher with no department on record cannot mark anyone, and is told why', async () => {
      const res = await attendance.post('/api/attendance/mark', mark('STU1'), { token: tokens.noDept });

      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/no department/i);
    });

    test('bulk marking skips (and reports) students from other departments', async () => {
      const res = await attendance.post('/api/attendance/mark-bulk', {
        subject: 'Maths', date: today(), records: [{ student_id: 'STU1', status: 'present' }, { student_id: 'ECE1', status: 'present' }]
      }, { token: tokens.teacher });

      expect(res.status).toBe(200);
      expect(firebase.__all('attendance').map((row) => row.student_id)).toEqual(['STU1']);
      expect(JSON.stringify(res.body)).toContain('ECE1');
    });

    test('the at-risk list is limited to the teacher\'s own department', async () => {
      firebase.__seed('attendance', 'a1', { student_id: 'ECE1', subject: 'Maths', date: '2025-01-01', status: 'absent', department: 'ECE' });

      const other = await attendance.get('/api/attendance/at-risk?department=ECE', { token: tokens.teacher });
      expect(other.status).toBe(403);

      const own = await attendance.get('/api/attendance/at-risk', { token: tokens.teacher });
      expect(own.status).toBe(200);
      expect(JSON.stringify(own.body)).not.toContain('ECE1');

      expect((await attendance.get('/api/attendance/at-risk?department=ECE', { token: tokens.admin })).status).toBe(200);
    });

    test('a teacher cannot read another department\'s student\'s attendance', async () => {
      expect((await attendance.get('/api/attendance/student/ECE1', { token: tokens.teacher })).status).toBe(403);
      expect((await attendance.get('/api/attendance/student/STU1', { token: tokens.teacher })).status).toBe(200);
    });
  });

  describe('marks', () => {
    const upload = (studentId, token) => marks.post('/api/marks/upload', {
      student_id: studentId, subject: 'Maths', exam_type: 'mid', marks_obtained: 40, total_marks: 50, exam_date: today()
    }, { token });

    test('uploading marks for another department\'s student is refused', async () => {
      expect((await upload('ECE1', tokens.teacher)).status).toBe(403);
      expect(firebase.__all('marks')).toHaveLength(0);
      expect((await upload('STU1', tokens.teacher)).status).toBe(200);
    });

    test('bulk upload rejects other-department rows', async () => {
      const res = await marks.post('/api/marks/upload-bulk', {
        subject: 'Maths', exam_type: 'mid', total_marks: 50, exam_date: today(),
        records: [{ student_id: 'STU1', marks_obtained: 40 }, { student_id: 'ECE1', marks_obtained: 41 }]
      }, { token: tokens.teacher });

      expect(res.status).toBe(200);
      expect(firebase.__all('marks').map((row) => row.student_id)).toEqual(['STU1']);
    });

    test('editing, deleting and reading another department\'s marks is refused', async () => {
      firebase.__seed('marks', 'm-ece', {
        student_id: 'ECE1', department: 'ECE', subject: 'Maths', exam_type: 'mid', marks_obtained: 10, total_marks: 50, exam_date: '2025-01-01'
      });

      expect((await marks.put('/api/marks/m-ece', { marks_obtained: 50 }, { token: tokens.teacher })).status).toBe(403);
      expect((await marks.delete('/api/marks/m-ece', { token: tokens.teacher })).status).toBe(403);
      expect((await marks.get('/api/marks/student/ECE1', { token: tokens.teacher })).status).toBe(403);
      expect(firebase.__read('marks', 'm-ece').marks_obtained).toBe(10);

      expect((await marks.delete('/api/marks/m-ece', { token: tokens.admin })).status).toBe(200);
    });

    test('a mark without a stored department falls back to the student\'s department', async () => {
      firebase.__seed('marks', 'm-old', { student_id: 'ECE1', subject: 'Maths', exam_type: 'mid', marks_obtained: 10, total_marks: 50, exam_date: '2025-01-01' });

      expect((await marks.delete('/api/marks/m-old', { token: tokens.teacher })).status).toBe(403);
    });
  });

  describe('assignments', () => {
    const create = (department, token) => assignments.post('/api/assignments', {
      title: 'Lab report', description: 'x', subject: 'Physics', department, year: 3, total_marks: 10,
      deadline: new Date(Date.now() + 86400000).toISOString()
    }, { token });

    test('a teacher publishes to their own department only', async () => {
      expect((await create('CSE', tokens.teacher)).status).toBe(201);
      expect((await create('ECE', tokens.teacher)).status).toBe(403);
      expect((await create('ECE', tokens.admin)).status).toBe(201);
    });
  });
});
