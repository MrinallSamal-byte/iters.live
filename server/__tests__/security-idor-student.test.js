/** @jest-environment node */

// Security deep-pass (student IDOR slice): marks, attendance, assignments,
// notes and files. Two students are seeded with doc ids DISTINCT from their
// registration numbers (the real-world shape the shared fixtures mask, where
// id === registration_number), plus a CSE teacher and an admin.

const fs = require('fs');
const os = require('os');
const path = require('path');

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iter-idor-'));
process.env.UPLOAD_DIR = uploadDir;

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());
jest.mock('../services/soa-data.service', () => {
  const owners = {
    A: {
      docId: 'stu-a', reg: 'REG-A',
      marksFor: [{ id: 'snap-A', student_id: 'REG-A', subject: 'SnapSubjectA', exam_type: 'Portal', marks_obtained: 11, total_marks: 100, exam_date: '2025-01-01' }],
      summaryFor: [{ subject: 'SnapSubjectA', exam_type: 'Portal', avg_marks: 11, avg_total: 100 }],
      attendanceRecords: [{ id: 'snap-att-A', student_id: 'REG-A', subject: 'SnapSubjectA', status: 'present' }],
      attendanceSummary: [{ subject: 'SnapSubjectA', total_classes: 10, present_count: 9, percentage: 90 }]
    },
    B: {
      docId: 'stu-b', reg: 'REG-B',
      marksFor: [{ id: 'snap-B', student_id: 'REG-B', subject: 'SnapSubjectB', exam_type: 'Portal', marks_obtained: 99, total_marks: 100, exam_date: '2025-01-01' }],
      summaryFor: [{ subject: 'SnapSubjectB', exam_type: 'Portal', avg_marks: 99, avg_total: 100 }],
      attendanceRecords: [{ id: 'snap-att-B', student_id: 'REG-B', subject: 'SnapSubjectB', status: 'absent' }],
      attendanceSummary: [{ subject: 'SnapSubjectB', total_classes: 10, present_count: 1, percentage: 10 }]
    }
  };
  return {
    getPortalSnapshotForUser: jest.fn(async ({ userId, registrationNumber } = {}) => {
      const key = registrationNumber || userId;
      const owner = Object.values(owners).find((item) => item.docId === key || item.reg === key);
      if (!owner) {
        return { source: 'postgres', userId: key || null, rawUserData: {}, normalizedData: {} };
      }
      return {
        source: 'postgres',
        userId: owner.docId,
        rawUserData: { portalRegistrationNumber: owner.reg, profile: { registration_number: owner.reg } },
        normalizedData: owner
      };
    }),
    buildMarksRouteData: jest.fn((normalizedData) => (
      normalizedData && normalizedData.marksFor
        ? { marks: normalizedData.marksFor, summary: normalizedData.summaryFor, cgpa: 9.5, semesterResults: [], source: 'soa_import' }
        : { marks: [], summary: [], cgpa: null, semesterResults: [], source: 'none' }
    )),
    buildAttendanceRouteData: jest.fn((normalizedData) => (
      normalizedData && normalizedData.attendanceSummary
        ? { records: normalizedData.attendanceRecords, summary: normalizedData.attendanceSummary, source: 'soa_import' }
        : { records: [], summary: [], source: 'none' }
    ))
  };
});

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const cacheService = require('../services/cache.service');
const marksRouter = require('../routes/marks.routes');
const attendanceRouter = require('../routes/attendance.routes');
const assignmentRouter = require('../routes/assignment.routes');
const notesRouter = require('../routes/notes.routes');
const filesRouter = require('../routes/file.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor } = require('../test-utils/fixtures');

const STU_A = {
  id: 'stu-a', registration_number: 'REG-A', portalRegistrationNumber: 'REG-A',
  name: 'Asha A', email: 'a@iter.edu', role: 'student', department: 'CSE', year: 3, section: 'A', is_active: true
};
const STU_B = {
  id: 'stu-b', registration_number: 'REG-B', portalRegistrationNumber: 'REG-B',
  name: 'Ravi B', email: 'b@iter.edu', role: 'student', department: 'ECE', year: 3, section: 'A', is_active: true
};
const TEACHER = {
  id: 'tch-cse', registration_number: 'REG-T', name: 'CSE Teacher',
  email: 't@iter.edu', role: 'teacher', department: 'CSE', is_active: true
};
const TEACHER2 = {
  id: 'tch-cse2', registration_number: 'REG-T2', name: 'Other CSE Teacher',
  email: 't2@iter.edu', role: 'teacher', department: 'CSE', is_active: true
};
const ADMIN = {
  id: 'adm-1', registration_number: 'REG-ADM', name: 'Admin',
  email: 'adm@iter.edu', role: 'admin', is_active: true
};
const ALL_USERS = [STU_A, STU_B, TEACHER, TEACHER2, ADMIN];

function multipart(fields, file) {
  const boundary = '----iterboundary';
  const parts = Object.entries(fields).map(([name, value]) => (
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
  ));
  if (file) {
    parts.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\n`
      + `Content-Type: ${file.type}\r\n\r\n${file.content}\r\n`
    );
  }
  parts.push(`--${boundary}--\r\n`);
  return {
    rawBody: Buffer.from(parts.join('')),
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
  };
}

describe('student IDOR deep-pass (marks/attendance/assignments/notes/files)', () => {
  let api;
  let tokens;
  let diskPath;
  let ownDeletePath;

  beforeAll(() => {
    api = startHarness('/api/marks', marksRouter, {
      extraRoutes: [
        { path: '/api/attendance', router: attendanceRouter },
        { path: '/api/assignments', router: assignmentRouter },
        { path: '/api/notes', router: notesRouter },
        { path: '/api/files', router: filesRouter }
      ]
    });
    tokens = {
      a: tokenFor(STU_A),
      b: tokenFor(STU_B),
      teacher: tokenFor(TEACHER),
      teacher2: tokenFor(TEACHER2),
      admin: tokenFor(ADMIN)
    };
    diskPath = path.join(uploadDir, 'shared.pdf');
    fs.writeFileSync(diskPath, 'FILE-CONTENT');
    ownDeletePath = path.join(uploadDir, 'own-delete.pdf');
  });

  afterAll(async () => {
    await api.close();
    fs.rmSync(uploadDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    firebase.__reset();
    guard.clearLiveUserCache();
    await cacheService.flush().catch(() => {});
    ALL_USERS.forEach((user) => firebase.__seed('users', user.id, user));
    fs.writeFileSync(diskPath, 'FILE-CONTENT');
    fs.writeFileSync(ownDeletePath, 'x');
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  const seedMarkForA = () => firebase.__seed('marks', 'mark-a', {
    student_id: 'stu-a', subject: 'UploadedA', exam_type: 'Midterm',
    marks_obtained: 42, total_marks: 50, exam_date: '2025-02-10', department: 'CSE', uploaded_by: 'tch-cse'
  });

  const seedAttendanceForA = () => {
    firebase.__seed('attendance', 'att-a1', { student_id: 'stu-a', subject: 'Maths', date: '2025-02-01', status: 'present', department: 'CSE' });
    firebase.__seed('attendance', 'att-a2', { student_id: 'stu-a', subject: 'Maths', date: '2025-02-02', status: 'present', department: 'CSE' });
  };

  describe('marks GET /student/:id — registration_number substitution + teacher scope', () => {
    test('a CSE teacher cannot read the ECE student via her registration_number (cache warmed by B)', async () => {
      // B reads her own marks via registration_number, warming cache key REG-B.
      const own = await api.get('/api/marks/student/REG-B', { token: tokens.b });
      expect(own.status).toBe(200);
      expect(JSON.stringify(own.body)).toContain('SnapSubjectB');

      const res = await api.get('/api/marks/student/REG-B', { token: tokens.teacher });
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('SnapSubjectB');
    });

    test('a CSE teacher cannot read the ECE student via registration_number (Firestore rows keyed by reg)', async () => {
      firebase.__seed('marks', 'mark-reg-b', {
        student_id: 'REG-B', subject: 'RegSecretB', exam_type: 'Midterm',
        marks_obtained: 99, total_marks: 100, exam_date: '2025-02-10', department: 'ECE'
      });

      const res = await api.get('/api/marks/student/REG-B', { token: tokens.teacher });
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('RegSecretB');
    });

    test('a CSE teacher cannot read the ECE student via doc id either, and an unknown id is not a 200', async () => {
      seedMarkForA();
      expect((await api.get('/api/marks/student/stu-b', { token: tokens.teacher })).status).toBe(403);
      expect((await api.get('/api/marks/student/no-such-student', { token: tokens.teacher })).status).toBe(404);
    });

    test('a CSE teacher CAN read her own-department student via registration_number (resolved to doc id)', async () => {
      seedMarkForA();
      const res = await api.get('/api/marks/student/REG-A', { token: tokens.teacher });
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).toContain('UploadedA');
    });

    test('student A reading herself via registration_number resolves to her doc-id records, never B\'s', async () => {
      seedMarkForA();
      const res = await api.get('/api/marks/student/REG-A', { token: tokens.a });
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).toContain('UploadedA');
      expect(JSON.stringify(res.body)).not.toContain('SnapSubjectB');

      expect((await api.get('/api/marks/student/stu-b', { token: tokens.a })).status).toBe(403);
      expect((await api.get('/api/marks/student/REG-B', { token: tokens.a })).status).toBe(403);
    });

    test('an admin may read any student via doc id or registration_number', async () => {
      seedMarkForA();
      expect((await api.get('/api/marks/student/stu-a', { token: tokens.admin })).status).toBe(200);
      const byReg = await api.get('/api/marks/student/REG-B', { token: tokens.admin });
      expect(byReg.status).toBe(200);
      expect(JSON.stringify(byReg.body)).toContain('SnapSubjectB');
    });

    test('unauthenticated reads/writes are 401', async () => {
      seedMarkForA();
      expect((await api.get('/api/marks/student/stu-a')).status).toBe(401);
      expect((await api.post('/api/marks/upload', {
        student_id: 'stu-a', subject: 'X', exam_type: 'Y', marks_obtained: 1, total_marks: 10
      })).status).toBe(401);
    });
  });

  describe('marks writes — role, department scope, mass-assignment', () => {
    test('student A cannot PUT or DELETE B\'s mark, by doc id or any body substitution', async () => {
      firebase.__seed('marks', 'mark-b', {
        student_id: 'stu-b', subject: 'MathsB', exam_type: 'Midterm',
        marks_obtained: 10, total_marks: 50, exam_date: '2025-02-10', department: 'ECE', uploaded_by: 'tch-cse'
      });
      expect((await api.put('/api/marks/mark-b', { marks_obtained: 50 }, { token: tokens.a })).status).toBe(403);
      expect((await api.delete('/api/marks/mark-b', { token: tokens.a })).status).toBe(403);
      expect(firebase.__read('marks', 'mark-b')).toMatchObject({ student_id: 'stu-b', marks_obtained: 10 });
    });

    test('PUT mass-assignment cannot move a mark to another student/department or forge uploaded_by/role', async () => {
      seedMarkForA();
      const res = await api.put('/api/marks/mark-a', {
        marks_obtained: 48,
        student_id: 'stu-b', department: 'ECE', role: 'admin',
        uploaded_by: 'stu-a', approved: true, status: 'graded'
      }, { token: tokens.teacher });
      expect(res.status).toBe(200);
      const stored = firebase.__read('marks', 'mark-a');
      expect(stored).toMatchObject({
        student_id: 'stu-a', department: 'CSE', marks_obtained: 48, uploaded_by: 'tch-cse', updated_by: 'tch-cse'
      });
      expect(stored.role).toBeUndefined();
      expect(stored.approved).toBeUndefined();
      expect(stored.status).toBeUndefined();
    });

    test('teacher upload for ECE student is 403 by doc id and 404 (no write) by registration_number', async () => {
      const body = (student_id) => ({ student_id, subject: 'Maths', exam_type: 'Midterm', marks_obtained: 5, total_marks: 50, exam_date: '2025-02-10' });
      expect((await api.post('/api/marks/upload', body('stu-b'), { token: tokens.teacher })).status).toBe(403);
      expect((await api.post('/api/marks/upload', body('REG-B'), { token: tokens.teacher })).status).toBe(404);
      expect(firebase.__all('marks')).toHaveLength(0);
    });

    test('bulk upload marks only in-scope students; doc-id and reg-number ECE rows are rejected', async () => {
      const res = await api.post('/api/marks/upload-bulk', {
        subject: 'Maths', exam_type: 'Quiz', total_marks: 25, exam_date: '2025-02-15',
        records: [
          { student_id: 'stu-a', marks_obtained: 20 },
          { student_id: 'stu-b', marks_obtained: 21 },
          { student_id: 'REG-B', marks_obtained: 22 }
        ]
      }, { token: tokens.teacher });
      expect(res.status).toBe(200);
      expect(res.body.data.marked).toBe(1);
      expect(firebase.__all('marks').map((row) => row.student_id)).toEqual(['stu-a']);
    });

    test('student A cannot upload/bulk-upload marks for B (role gate)', async () => {
      const body = { subject: 'Maths', exam_type: 'Quiz', total_marks: 25, records: [{ student_id: 'stu-b', marks_obtained: 1 }] };
      expect((await api.post('/api/marks/upload-bulk', body, { token: tokens.a })).status).toBe(403);
      expect(firebase.__all('marks')).toHaveLength(0);
    });
  });

  describe('attendance GET /student/:id — registration_number substitution + teacher scope', () => {
    test('a CSE teacher cannot read the ECE student via registration_number (cache warmed by B)', async () => {
      const own = await api.get('/api/attendance/student/REG-B', { token: tokens.b });
      expect(own.status).toBe(200);
      expect(JSON.stringify(own.body)).toContain('SnapSubjectB');

      const res = await api.get('/api/attendance/student/REG-B', { token: tokens.teacher });
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('SnapSubjectB');
    });

    test('a CSE teacher cannot read the ECE student via registration_number (Firestore rows keyed by reg)', async () => {
      firebase.__seed('attendance', 'att-reg-b', {
        student_id: 'REG-B', subject: 'RegSecretB', date: '2025-02-01', status: 'absent', department: 'ECE'
      });
      const res = await api.get('/api/attendance/student/REG-B', { token: tokens.teacher });
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('RegSecretB');
    });

    test('own-department teacher and self reads via registration_number resolve to doc-id records', async () => {
      seedAttendanceForA();
      const byTeacher = await api.get('/api/attendance/student/REG-A', { token: tokens.teacher });
      expect(byTeacher.status).toBe(200);
      expect(byTeacher.body.data.summary[0]).toMatchObject({ subject: 'Maths', total_classes: 2, present_count: 2 });

      const bySelf = await api.get('/api/attendance/student/REG-A', { token: tokens.a });
      expect(bySelf.status).toBe(200);
      expect(bySelf.body.data.summary[0]).toMatchObject({ subject: 'Maths', total_classes: 2 });

      expect((await api.get('/api/attendance/student/stu-b', { token: tokens.a })).status).toBe(403);
      expect((await api.get('/api/attendance/student/REG-B', { token: tokens.a })).status).toBe(403);
      expect((await api.get('/api/attendance/student/no-such-student', { token: tokens.teacher })).status).toBe(404);
    });

    test('admin may read via registration_number', async () => {
      const res = await api.get('/api/attendance/student/REG-B', { token: tokens.admin });
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).toContain('SnapSubjectB');
    });
  });

  describe('attendance writes/summary — scope, bulk, student-owned aggregates', () => {
    const today = () => new Date().toISOString().slice(0, 10);

    test('student A cannot mark B; teacher bulk rejects ECE rows by doc id and reg number', async () => {
      expect((await api.post('/api/attendance/mark', {
        student_id: 'stu-b', subject: 'Maths', date: today(), status: 'present'
      }, { token: tokens.a })).status).toBe(403);

      const res = await api.post('/api/attendance/mark-bulk', {
        subject: 'Maths', date: today(),
        records: [
          { student_id: 'stu-a', status: 'present' },
          { student_id: 'stu-b', status: 'present' },
          { student_id: 'REG-B', status: 'present' }
        ]
      }, { token: tokens.teacher });
      expect(res.status).toBe(200);
      expect(res.body.data.marked).toBe(1);
      expect(firebase.__all('attendance').map((row) => row.student_id)).toEqual(['stu-a']);
    });

    test('single mark by a CSE teacher for the ECE student (doc id) is 403 with no write', async () => {
      const res = await api.post('/api/attendance/mark', {
        student_id: 'stu-b', subject: 'Maths', date: today(), status: 'present',
        department: 'CSE', marked_by: 'stu-a'
      }, { token: tokens.teacher });
      expect(res.status).toBe(403);
      expect(firebase.__all('attendance')).toHaveLength(0);
    });

    test('at-risk: teacher cannot query another department; student cannot call it', async () => {
      firebase.__seed('attendance', 'risk-b', { student_id: 'stu-b', subject: 'Maths', date: '2025-02-01', status: 'absent', department: 'ECE' });
      expect((await api.get('/api/attendance/at-risk?department=ECE', { token: tokens.teacher })).status).toBe(403);
      expect((await api.get('/api/attendance/at-risk', { token: tokens.a })).status).toBe(403);
      const own = await api.get('/api/attendance/at-risk', { token: tokens.teacher });
      expect(own.status).toBe(200);
      expect(JSON.stringify(own.body)).not.toContain('stu-b');
    });

    test('summary and bunk-plan ignore any student substitution and count only the caller', async () => {
      seedAttendanceForA();
      firebase.__seed('attendance', 'att-b1', { student_id: 'stu-b', subject: 'Physics', date: '2025-02-01', status: 'absent', department: 'ECE' });

      const summary = await api.get('/api/attendance/summary?student_id=stu-b', { token: tokens.a });
      expect(summary.status).toBe(200);
      expect(summary.body.data.overall.totalClasses).toBe(2);

      const bunk = await api.get('/api/attendance/bunk-plan?student_id=stu-b', { token: tokens.a });
      expect(bunk.status).toBe(200);
      expect(bunk.body.subjects.map((item) => item.subject)).toEqual(['Maths']);
    });
  });

  describe('assignments — cross-student and mass-assignment', () => {
    const createAssignment = async (overrides = {}, token = tokens.teacher) => {
      const res = await api.post('/api/assignments', {
        title: 'Lab report', subject: 'Physics', department: 'CSE', year: 3,
        total_marks: 20, deadline: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
        ...overrides
      }, { token });
      expect(res.status).toBe(201);
      return res.body.data.id;
    };

    test('create mass-assignment cannot forge created_by/is_active', async () => {
      const id = await createAssignment({ created_by: 'tch-cse2', is_active: false, status: 'graded' });
      const stored = firebase.__read('assignments', id);
      expect(stored).toMatchObject({ created_by: 'tch-cse', is_active: true });
      expect(stored.status).toBeUndefined();
    });

    test('B cannot read A\'s submission-grade state via my-submission; A cannot grade/list/submissions of B', async () => {
      const id = await createAssignment();
      const submit = await api.post(`/api/assignments/${id}/submit`, {
        submission_text: 'A answer',
        student_id: 'stu-b', status: 'graded', marks_obtained: 20, graded_by: 'stu-a', is_late: true
      }, { token: tokens.a });
      expect(submit.status).toBe(200);

      const rows = firebase.__all('assignment_submissions');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ student_id: 'stu-a', status: 'submitted', submission_text: 'A answer' });
      expect(rows[0].marks_obtained).toBeUndefined();
      expect(rows[0].graded_by).toBeUndefined();

      expect((await api.get(`/api/assignments/${id}/my-submission`, { token: tokens.b })).status).toBe(404);
      expect((await api.post(`/api/assignments/${id}/grade`, { student_id: 'stu-a', marks_obtained: 1 }, { token: tokens.a })).status).toBe(403);
      expect((await api.get(`/api/assignments/${id}/submissions`, { token: tokens.a })).status).toBe(403);
      expect((await api.put(`/api/assignments/${id}`, { title: 'Hijacked' }, { token: tokens.a })).status).toBe(403);
      expect((await api.delete(`/api/assignments/${id}`, { token: tokens.a })).status).toBe(403);
    });

    test('a non-owner CSE teacher cannot list/grade/edit the assignment (canManage)', async () => {
      const id = await createAssignment();
      await api.post(`/api/assignments/${id}/submit`, { submission_text: 'x' }, { token: tokens.a });

      expect((await api.get(`/api/assignments/${id}/submissions`, { token: tokens.teacher2 })).status).toBe(403);
      expect((await api.post(`/api/assignments/${id}/grade`, { student_id: 'stu-a', marks_obtained: 1 }, { token: tokens.teacher2 })).status).toBe(403);
      expect((await api.put(`/api/assignments/${id}`, { title: 'Hijacked' }, { token: tokens.teacher2 })).status).toBe(403);
      expect(firebase.__all('assignment_submissions')[0].status).toBe('submitted');
    });

    test('owner PUT mass-assignment cannot transfer ownership, close, or change department/year', async () => {
      const id = await createAssignment();
      const res = await api.put(`/api/assignments/${id}`, {
        title: 'Fixed title', created_by: 'stu-a', is_active: false,
        department: 'ECE', year: 1, status: 'graded'
      }, { token: tokens.teacher });
      expect(res.status).toBe(200);
      expect(firebase.__read('assignments', id)).toMatchObject({
        title: 'Fixed title', created_by: 'tch-cse', is_active: true, department: 'CSE', year: 3
      });
    });

    test('A cannot attach B\'s file to A\'s submission', async () => {
      const id = await createAssignment();
      firebase.__seed('files', 'file-b', { uploaded_by: 'stu-b', category: 'assignment', approved: true });
      const res = await api.post(`/api/assignments/${id}/submit`, { file_id: 'file-b' }, { token: tokens.a });
      expect(res.status).toBe(403);
      expect(firebase.__all('assignment_submissions')).toHaveLength(0);
    });
  });

  const seedNote = (id, overrides = {}) => firebase.__seed('notes', id, {
    title: `Note ${id}`, subject: 'Maths', branch: 'CSE', semester: 3, type: 'lecture',
    description: '', file_path: `${id}.pdf`, file_size: '1.00 MB',
    uploaded_by: 'tch-cse', status: 'approved', created_at: '2025-01-01T00:00:00.000Z',
    ...overrides
  });

  describe('notes — approved-only reads, favorites are per-caller', () => {
    test('pending notes are invisible to students on list/detail/download/view', async () => {
      seedNote('approved-note');
      seedNote('pending-note', { status: 'pending', title: 'PendingSecret' });

      const list = await api.get('/api/notes', { token: tokens.a });
      expect(list.body.notes.map((note) => note.id)).toEqual(['approved-note']);
      expect((await api.get('/api/notes/pending-note', { token: tokens.a })).status).toBe(404);
      expect((await api.get('/api/notes/pending-note/download', { token: tokens.a, raw: true })).status).toBe(404);
      expect((await api.get('/api/notes/pending-note/view', { token: tokens.a, raw: true })).status).toBe(404);
      expect((await api.get('/api/notes/approved-note')).status).toBe(401);
    });

    test('favoriting a pending or nonexistent note is 404 and stores nothing', async () => {
      seedNote('pending-note', { status: 'pending' });
      expect((await api.post('/api/notes/pending-note/favorite', {}, { token: tokens.a })).status).toBe(404);
      expect((await api.post('/api/notes/no-such-note/favorite', {}, { token: tokens.a })).status).toBe(404);
      expect(firebase.__all('note_favorites')).toHaveLength(0);
    });

    test('favorite toggle is per-caller: A toggling never touches B\'s favorite', async () => {
      seedNote('shared-note');
      firebase.__seed('note_favorites', 'fav-b', { note_id: 'shared-note', user_id: 'stu-b', created_at: '2025-01-02T00:00:00.000Z' });

      const added = await api.post('/api/notes/shared-note/favorite', { user_id: 'stu-b' }, { token: tokens.a });
      expect(added.status).toBe(200);
      expect(added.body.is_favorited).toBe(true);
      const both = firebase.__all('note_favorites');
      expect(both.map((row) => row.user_id).sort()).toEqual(['stu-a', 'stu-b']);

      await api.post('/api/notes/shared-note/favorite', {}, { token: tokens.a });
      expect(firebase.__all('note_favorites').map((row) => row.user_id)).toEqual(['stu-b']);
    });

    test('stats counts only the caller\'s downloads/favorites', async () => {
      seedNote('stats-note');
      firebase.__seed('note_favorites', 'fav-b', { note_id: 'stats-note', user_id: 'stu-b' });
      firebase.__seed('note_downloads', 'dl-b', { note_id: 'stats-note', user_id: 'stu-b' });
      const res = await api.get('/api/notes/stats?user_id=stu-b', { token: tokens.a });
      expect(res.status).toBe(200);
      expect(res.body.savedNotes).toBe(0);
      expect(res.body.downloadedNotes).toBe(0);
    });

    test('students cannot upload notes; teacher upload cannot forge status/uploaded_by', async () => {
      const asStudent = await api.post('/api/notes/upload', undefined, {
        token: tokens.a,
        ...multipart({ title: 'T', subject: 'Maths' }, { name: 'x.pdf', type: 'application/pdf', content: '%PDF-x' })
      });
      expect(asStudent.status).toBe(403);
      expect(firebase.__all('notes')).toHaveLength(0);

      const asTeacher = await api.post('/api/notes/upload', undefined, {
        token: tokens.teacher,
        ...multipart(
          { title: 'TeacherNote', subject: 'Maths', status: 'pending', uploaded_by: 'stu-b' },
          { name: 't.pdf', type: 'application/pdf', content: '%PDF-t' }
        )
      });
      expect(asTeacher.status).toBe(200);
      expect(firebase.__all('notes')[0]).toMatchObject({ status: 'approved', uploaded_by: 'tch-cse' });
    });
  });

  const seedFile = (id, overrides = {}) => firebase.__seed('files', id, {
    original_name: `${id}.pdf`, stored_name: `${id}-stored.pdf`, file_path: diskPath,
    checksum: 'sha-secret', category: 'note', subject: 'Maths', file_size: 100,
    download_count: 0, approved: true, uploaded_by: 'stu-b', created_at: '2025-01-01T00:00:00.000Z',
    ...overrides
  });

  describe('files — download/delete/approve authorization', () => {
    test('A cannot download B\'s pending file, delete it, or approve it; B\'s approved file is published', async () => {
      seedFile('b-pending', { approved: false, status: 'pending' });
      seedFile('b-approved', { approved: true, status: 'approved' });

      expect((await api.get('/api/files/download/b-pending', { token: tokens.a, raw: true })).status).toBe(403);
      expect((await api.get('/api/files/download/b-approved', { token: tokens.a, raw: true })).status).toBe(200);
      expect((await api.delete('/api/files/b-pending', { token: tokens.a })).status).toBe(403);
      expect(firebase.__read('files', 'b-pending')).toBeTruthy();
      expect((await api.post('/api/files/approve/b-pending', {}, { token: tokens.a })).status).toBe(403);
      expect((await api.post('/api/files/approve/b-pending', {}, { token: tokens.teacher })).status).toBe(403);
      expect(firebase.__read('files', 'b-pending').approved).toBe(false);
    });

    test('A can download and delete her own pending file; unauthenticated is 401', async () => {
      seedFile('a-pending', { approved: false, status: 'pending', uploaded_by: 'stu-a', file_path: ownDeletePath });
      expect((await api.get('/api/files/download/a-pending', { token: tokens.a, raw: true })).status).toBe(200);
      expect((await api.get('/api/files/download/b-pending')).status).toBe(401);
      expect((await api.delete('/api/files/a-pending', { token: tokens.a })).status).toBe(200);
      expect(firebase.__read('files', 'a-pending')).toBeUndefined();
    });

    test('student list never shows pending files; mine=true is server-scoped to the caller', async () => {
      seedFile('b-pending-list', { approved: false, status: 'pending' });
      seedFile('b-approved-list', { approved: true });
      seedFile('a-approved-list', { approved: true, uploaded_by: 'stu-a' });

      const all = await api.get('/api/files?approved=false', { token: tokens.a });
      expect(all.body.data.files.map((file) => file.id).sort()).toEqual(['a-approved-list', 'b-approved-list']);

      const mine = await api.get('/api/files?mine=true', { token: tokens.a });
      expect(mine.body.data.files.map((file) => file.id)).toEqual(['a-approved-list']);
    });

    test('upload mass-assignment cannot forge approval, status or uploader', async () => {
      const res = await api.post('/api/files/upload', undefined, {
        token: tokens.a,
        ...multipart(
          { category: 'assignment', subject: 'Maths', approved: 'true', status: 'approved', uploaded_by: 'stu-b' },
          { name: 'essay.pdf', type: 'application/pdf', content: '%PDF-essay' }
        )
      });
      expect(res.status).toBe(201);
      const stored = firebase.__read('files', res.body.data.id);
      expect(stored).toMatchObject({ uploaded_by: 'stu-a', approved: false, status: 'pending' });
    });
  });
});
