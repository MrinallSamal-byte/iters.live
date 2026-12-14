/** @jest-environment node */

// End-to-end attendance lifecycle across the real routers (one HTTP server,
// shared fake Firestore): teacher bulk-marks a class -> student summary ->
// same-session re-mark (upsert) -> cross-department attempts on BOTH bulk
// surfaces -> future-dated bulk -> student hits teacher endpoints -> teacher
// at-risk reflects the new below-threshold student -> bunk-plan vs planner.
//
// Two bulk surfaces exist and their cross-department semantics DIFFER (both
// asserted as-is below; neither is conflated with the other):
//   * POST /api/attendance/mark-bulk (JSON, attendance.routes): per-student
//     scope rejection reported in `data.rejected`; valid rows still marked.
//     200 when >=1 marked, 400 when none marked (even if the only reason is
//     department scope — NOT a whole-request 403).
//   * POST /api/bulk/attendance/import (CSV file, bulk.routes +
//     bulk-operations.service): whole import refused 403, nothing written,
//     when any known student is outside the teacher's department.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());
jest.mock('../services/soa-data.service', () => ({
  getPortalSnapshotForUser: jest.fn().mockResolvedValue({ normalizedData: {} }),
  buildAttendanceRouteData: jest.fn(() => ({ records: [], summary: [], source: 'none' })),
  buildMarksRouteData: jest.fn(() => ({ marks: [], summary: [] }))
}));

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const cacheService = require('../services/cache.service');
const attendanceRouter = require('../routes/attendance.routes');
const teacherRouter = require('../routes/teacher.routes');
const bulkRouter = require('../routes/bulk.routes');
const { planAttendance } = require('../services/attendance-planner.service');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

const DAY = 24 * 60 * 60 * 1000;
const isoDay = (offsetDays) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

const ECE_STUDENT = {
  id: 'ECE1', registration_number: 'ECE1', name: 'Ece Student', email: 'ece1@iter.edu',
  role: 'student', department: 'ECE', year: 3, section: 'A', is_active: true
};

function csvMultipart(fileName, content) {
  const boundary = '----iterE2EAttendanceBoundary';
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: text/csv\r\n\r\n`;
  const body = Buffer.concat([Buffer.from(head), Buffer.from(content), Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return { body, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length } };
}

describe('e2e attendance flow', () => {
  let api;
  let tokens;

  beforeAll(() => {
    api = startHarness('/api/attendance', attendanceRouter, {
      extraRoutes: [
        { path: '/api/teacher', router: teacherRouter },
        { path: '/api/bulk', router: bulkRouter }
      ]
    });
    tokens = {
      teacher: tokenFor(USERS.teacher), // CSE
      student: tokenFor(USERS.student), // STU1, CSE 3/A
      student2: tokenFor(USERS.student2), // STU2, CSE 3/A
      admin: tokenFor(USERS.admin)
    };
  });

  afterAll(() => api.close());

  beforeEach(async () => {
    firebase.__reset();
    guard.clearLiveUserCache();
    await cacheService.flush().catch(() => {});
    [...Object.values(USERS), ECE_STUDENT].forEach((user) => firebase.__seed('users', user.id, user));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  const rows = () => firebase.__all('attendance');
  const rowsFor = (studentId, subject) => rows().filter(
    (row) => row.student_id === studentId && (!subject || row.subject === subject)
  );
  const bulkMark = (body, token = tokens.teacher) => api.post('/api/attendance/mark-bulk', body, { token });
  const importCsv = (content, token = tokens.teacher) => {
    const upload = csvMultipart('attendance.csv', content);
    return api.upload('/api/bulk/attendance/import', upload.body, upload.headers, { token });
  };
  const studentSummary = (studentId = 'STU1', token = tokens.student) =>
    api.get(`/api/attendance/student/${studentId}`, { token });
  const mathsSummary = (body) => body.data.summary.find((item) => item.subject === 'Maths');

  test('lifecycle: bulk mark -> summary -> re-mark upsert -> cross-dept/future/student refusals -> absences -> at-risk -> bunk-plan oracle', async () => {
    const d6 = isoDay(-6);
    const d5 = isoDay(-5);
    const d4 = isoDay(-4);
    const d3 = isoDay(-3);
    const d2 = isoDay(-2);
    const d1 = isoDay(-1);
    const future = isoDay(3);

    // --- 1. Teacher bulk-marks own-department class over 4 sessions.
    // STU1: P P P A = 3/4 = 75% (exactly at requirement). STU2: 4/4.
    const phase1 = [
      { date: d6, stu1: 'present', stu2: 'present' },
      { date: d5, stu1: 'present', stu2: 'present' },
      { date: d4, stu1: 'present', stu2: 'present' },
      { date: d3, stu1: 'absent', stu2: 'present' }
    ];
    for (const day of phase1) {
      const res = await bulkMark({
        subject: 'Maths',
        date: day.date,
        records: [
          { student_id: 'STU1', status: day.stu1 },
          { student_id: 'STU2', status: day.stu2 }
        ]
      });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toMatchObject({ subject: 'Maths', date: day.date, marked: 2, rejected: [] });
    }
    expect(rows()).toHaveLength(8);
    expect(rowsFor('STU1', 'Maths')[0]).toMatchObject({ department: 'CSE', year: 3, section: 'A', marked_by: 'TCH1' });

    // --- 2. Student summary reflects present/absent counts.
    const summary1 = await studentSummary();
    expect(summary1.status).toBe(200);
    expect(summary1.body.data.records).toHaveLength(4);
    expect(mathsSummary(summary1.body)).toEqual({
      subject: 'Maths', total_classes: 4, present_count: 3, percentage: 75
    });

    const charts = await api.get('/api/attendance/summary', { token: tokens.student });
    expect(charts.status).toBe(200);
    expect(charts.body.data.overall).toEqual({ totalClasses: 4, present: 3, absent: 1, percentage: 75 });
    expect(charts.body.data.subjectWise).toEqual([{
      subject: 'Maths', total: 4, present: 3, absent: 1, percentage: 75
    }]);

    // Baseline: exactly at threshold -> not at-risk on either endpoint.
    const teacherAtRiskBaseline = await api.get('/api/teacher/at-risk', { token: tokens.teacher });
    expect(teacherAtRiskBaseline.status).toBe(200);
    expect(teacherAtRiskBaseline.body).toEqual({ success: true, data: [], threshold: 75 });

    const attendanceAtRiskBaseline = await api.get('/api/attendance/at-risk', { token: tokens.teacher });
    expect(attendanceAtRiskBaseline.status).toBe(200);
    expect(attendanceAtRiskBaseline.body).toMatchObject({ success: true, threshold: 75, count: 0, students: [] });

    // --- 3. Teacher re-marks the same session (d5): actual upsert semantics
    // are update-in-place — still one row for (student, subject, date), the
    // status flips, totals do not grow, and the cached summary is refreshed.
    const remark = await bulkMark({
      subject: 'Maths',
      date: d5,
      records: [{ student_id: 'STU1', status: 'absent', remarks: 'correction' }]
    });
    expect(remark.status).toBe(200);
    expect(remark.body.data).toMatchObject({ marked: 1, rejected: [] });

    const stu1AfterRemark = rowsFor('STU1', 'Maths');
    expect(stu1AfterRemark).toHaveLength(4);
    expect(stu1AfterRemark.filter((row) => row.date === d5)).toHaveLength(1);
    expect(stu1AfterRemark.find((row) => row.date === d5)).toMatchObject({ status: 'absent', remarks: 'correction' });
    expect(rows()).toHaveLength(8);

    const summary2 = await studentSummary();
    expect(mathsSummary(summary2.body)).toEqual({
      subject: 'Maths', total_classes: 4, present_count: 2, percentage: 50
    });

    // --- 4a. Cross-department student via CSV bulk import: whole import
    // 403, nothing written — not even the own-department row listed first.
    const crossImport = await importCsv(
      `student_id,subject,date,status,remarks\nSTU1,Circuits,${d1},present,\nECE1,Circuits,${d1},present,\n`
    );
    expect(crossImport.status).toBe(403);
    expect(crossImport.body.success).toBe(false);
    expect(crossImport.body.message).toMatch(/outside your department/);
    expect(rows().filter((row) => row.subject === 'Circuits')).toHaveLength(0);
    expect(rowsFor('ECE1')).toHaveLength(0);
    expect(rows()).toHaveLength(8);

    // --- 4b. Future-dated JSON bulk: actual behavior is a whole-request
    // 400 (session-fields validation) and nothing is written.
    const futureBulk = await bulkMark({
      subject: 'Maths',
      date: future,
      records: [
        { student_id: 'STU1', status: 'present' },
        { student_id: 'STU2', status: 'present' }
      ]
    });
    expect(futureBulk.status).toBe(400);
    expect(futureBulk.body.success).toBe(false);
    expect(futureBulk.body.message).toMatch(/future/);
    expect(rows().filter((row) => row.date === future)).toHaveLength(0);
    expect(rows()).toHaveLength(8);

    // --- 4c. Student tries teacher endpoints: 403, nothing written.
    const asStudent = await bulkMark({
      subject: 'Maths',
      date: d1,
      records: [{ student_id: 'STU1', status: 'present' }]
    }, tokens.student);
    expect(asStudent.status).toBe(403);
    expect(rows().filter((row) => row.date === d1)).toHaveLength(0);
    expect(rows()).toHaveLength(8);

    expect((await api.get('/api/teacher/at-risk', { token: tokens.student })).status).toBe(403);
    expect((await api.get('/api/attendance/at-risk', { token: tokens.student })).status).toBe(403);

    // --- 5. Further absences push STU1 below the threshold.
    // STU1 final Maths: P(d6) A(d5, corrected) P(d4) A(d3) A(d2) = 2/5 = 40%.
    const finalDay = await bulkMark({
      subject: 'Maths',
      date: d2,
      records: [
        { student_id: 'STU1', status: 'absent' },
        { student_id: 'STU2', status: 'present' }
      ]
    });
    expect(finalDay.status).toBe(200);
    expect(finalDay.body.data).toMatchObject({ marked: 2, rejected: [] });
    expect(rows()).toHaveLength(10);

    const summary3 = await studentSummary();
    expect(mathsSummary(summary3.body)).toEqual({
      subject: 'Maths', total_classes: 5, present_count: 2, percentage: 40
    });
    const chartsFinal = await api.get('/api/attendance/summary', { token: tokens.student });
    expect(chartsFinal.body.data.overall).toEqual({ totalClasses: 5, present: 2, absent: 3, percentage: 40 });

    // --- 6. Teacher at-risk reflects the new below-threshold student.
    const teacherAtRisk = await api.get('/api/teacher/at-risk', { token: tokens.teacher });
    expect(teacherAtRisk.status).toBe(200);
    expect(teacherAtRisk.body.threshold).toBe(75);
    expect(teacherAtRisk.body.data).toEqual([{
      id: 'STU1', name: 'Asha Student', reg: 'STU1', attendancePercent: 40, present: 2, total: 5
    }]);
    expect(JSON.stringify(teacherAtRisk.body)).not.toContain('ECE1');

    const attendanceAtRisk = await api.get('/api/attendance/at-risk', { token: tokens.teacher });
    expect(attendanceAtRisk.status).toBe(200);
    expect(attendanceAtRisk.body).toMatchObject({ success: true, threshold: 75, count: 1 });
    expect(attendanceAtRisk.body.students).toEqual([{
      student_id: 'STU1',
      name: 'Asha Student',
      registration_number: 'STU1',
      overallPercentage: 40,
      subjects: [{ subject: 'Maths', attended: 2, total: 5, percentage: 40 }]
    }]);

    // --- 7. Bunk-plan for that student matches the planner oracle.
    const oracle75 = planAttendance({ attended: 2, held: 5 }, 75);
    expect(oracle75).toMatchObject({ attended: 2, held: 5, percent: 40, canMiss: 0, recoverNeeded: 7 });

    const bunk75 = await api.get('/api/attendance/bunk-plan?threshold=75', { token: tokens.student });
    expect(bunk75.status).toBe(200);
    expect(bunk75.body).toMatchObject({ success: true, threshold: 75, overallPercentage: 40 });
    expect(bunk75.body.subjects).toEqual([{
      subject: 'Maths',
      attended: 2,
      total: 5,
      percentage: 40,
      canMiss: oracle75.canMiss,
      recoverNeeded: oracle75.recoverNeeded
    }]);

    const oracle80 = planAttendance({ attended: 2, held: 5 }, 80);
    expect(oracle80).toMatchObject({ canMiss: 0, recoverNeeded: 10 });
    const bunk80 = await api.get('/api/attendance/bunk-plan?threshold=80', { token: tokens.student });
    expect(bunk80.body.subjects[0]).toMatchObject({
      subject: 'Maths', attended: 2, total: 5, percentage: 40,
      canMiss: oracle80.canMiss, recoverNeeded: oracle80.recoverNeeded
    });
  });

  test('JSON mark-bulk cross-department (mixed): actual semantics are partial — 200, reported rejection, own row written, cross row not', async () => {
    const res = await bulkMark({
      subject: 'Physics',
      date: isoDay(-1),
      records: [
        { student_id: 'STU1', status: 'present' },
        { student_id: 'ECE1', status: 'present' }
      ]
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.marked).toBe(1);
    expect(res.body.data.rejected).toEqual([
      { student_id: 'ECE1', error: 'You can only manage students in your own department' }
    ]);
    expect(rows().map((row) => row.student_id)).toEqual(['STU1']);
  });

  test('JSON mark-bulk cross-department (only student): actual semantics are 400 with the scope rejection reported, nothing written — not a 403', async () => {
    const res = await bulkMark({
      subject: 'Physics',
      date: isoDay(-1),
      records: [{ student_id: 'ECE1', status: 'present' }]
    });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toMatch(/Marked 0 of 1 students/);
    expect(res.body.data.marked).toBe(0);
    expect(res.body.data.rejected).toEqual([
      { student_id: 'ECE1', error: 'You can only manage students in your own department' }
    ]);
    expect(rows()).toHaveLength(0);
  });

  test('single /mark contrasts with bulk: cross-department and student attempts are atomic 403s, nothing written', async () => {
    const cross = await api.post('/api/attendance/mark', {
      student_id: 'ECE1', subject: 'Maths', date: isoDay(-1), status: 'present'
    }, { token: tokens.teacher });
    expect(cross.status).toBe(403);
    expect(cross.body.message).toMatch(/own department/);

    const asStudent = await api.post('/api/attendance/mark', {
      student_id: 'STU1', subject: 'Maths', date: isoDay(-1), status: 'present'
    }, { token: tokens.student });
    expect(asStudent.status).toBe(403);

    expect(rows()).toHaveLength(0);
  });

  test('CSV bulk import (own department) writes rows a student summary then reflects, and re-import upserts', async () => {
    const header = 'student_id,subject,date,status,remarks\n';
    const day = isoDay(-2);

    const first = await importCsv(`${header}STU1,Maths,${day},present,\nSTU2,Maths,${day},absent,\n`);
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ success: 2, failed: 0, errors: [] });

    const stu1First = await studentSummary();
    expect(mathsSummary(stu1First.body)).toEqual({
      subject: 'Maths', total_classes: 1, present_count: 1, percentage: 100
    });

    const corrected = await importCsv(`${header}STU1,Maths,${day},absent,corrected\nSTU2,Maths,${day},absent,\n`);
    expect(corrected.status).toBe(200);
    expect(corrected.body.data).toMatchObject({ success: 2, failed: 0 });

    expect(rowsFor('STU1', 'Maths')).toHaveLength(1);
    expect(rowsFor('STU1', 'Maths')[0]).toMatchObject({ date: day, status: 'absent', remarks: 'corrected', department: 'CSE' });

    const stu1Second = await studentSummary();
    expect(mathsSummary(stu1Second.body)).toEqual({
      subject: 'Maths', total_classes: 1, present_count: 0, percentage: 0
    });
  });

  test('CSV bulk import future-dated row: actual semantics are per-row — 200 with the valid row written and the future row reported failed', async () => {
    const header = 'student_id,subject,date,status,remarks\n';
    const res = await importCsv(
      `${header}STU1,Chemistry,${isoDay(3)},present,\nSTU1,Chemistry,${isoDay(-1)},present,\n`
    );
    expect(res.status).toBe(200);
    expect(res.body.data.success).toBe(1);
    expect(res.body.data.failed).toBe(1);
    expect(res.body.data.errors).toEqual([
      { row: 2, student_id: 'STU1', error: 'date cannot be in the future' }
    ]);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ student_id: 'STU1', subject: 'Chemistry', date: isoDay(-1), status: 'present' });
  });

  test('duplicate student entries within one JSON bulk payload: last entry wins, single upserted row', async () => {
    const res = await bulkMark({
      subject: 'Maths',
      date: isoDay(-1),
      records: [
        { student_id: 'STU1', status: 'present' },
        { student_id: 'STU1', status: 'absent' },
        { student_id: 'STU2', status: 'late' }
      ]
    });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ marked: 2, rejected: [] });
    expect(rowsFor('STU1', 'Maths')).toHaveLength(1);
    expect(rowsFor('STU1', 'Maths')[0].status).toBe('absent');
    expect(rowsFor('STU2', 'Maths')[0].status).toBe('late');

    // 'late' still counts as attended in the student summary.
    const stu2 = await api.get('/api/attendance/student/STU2', { token: tokens.teacher });
    expect(stu2.status).toBe(200);
    expect(mathsSummary(stu2.body)).toMatchObject({ total_classes: 1, present_count: 1, percentage: 100 });
  });
});
