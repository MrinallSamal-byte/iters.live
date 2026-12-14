/** @jest-environment node */

// End-to-end student dashboard data lifecycle, assembled the way
// client/js/pages/student-dashboard.js consumes it: attendance summary,
// marks summary/CGPA, class assignments, events, the bunk-budget strip
// (GET /attendance/bunk-plan?threshold=75) and the deadlines strip
// (GET /agenda). All routers share one fake Firestore via the
// route-harness multi-router pattern (see file-notes.test.js).
//
// Two tiers are covered:
//  - firebase rows seeded directly (attendance / marks / assignments /
//    events), asserted against values recomputed in this file from the
//    seed constants, never from another endpoint's response;
//  - a portal-snapshot student (server-written portalRegistrationNumber +
//    portalData on their own users doc, no firebase rows), whose
//    marks/attendance/bunk-plan must come from the gated SOA snapshot
//    tier (soa_import) for the owner only.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const cacheService = require('../services/cache.service');
const attendanceRouter = require('../routes/attendance.routes');
const marksRouter = require('../routes/marks.routes');
const assignmentRouter = require('../routes/assignment.routes');
const eventRouter = require('../routes/event.routes');
const agendaRouter = require('../routes/agenda.routes');
const { planAttendance } = require('../services/attendance-planner.service');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const inHours = (hours) => new Date(Date.now() + hours * HOUR).toISOString();
const isoDay = (offsetDays) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);
const pct2 = (present, total) => (total ? Number(((present * 100) / total).toFixed(2)) : 0);

// A student of another department/year: sees neither STU1's class
// assignments nor them on the agenda, and has no rows of their own.
const OTHER_CLASS_STUDENT = {
  id: 'STU3', registration_number: 'STU3', name: 'Meera OtherClass', email: 'meera@iter.edu',
  role: 'student', department: 'ECE', year: 2, section: 'B', is_active: true
};

// Server-written portal marker on the owner's own doc is the only thing
// that may unlock the snapshot (audit F5): portalRegistrationNumber is
// written by the portal import, portalData is the normalized snapshot.
function portalStudentUser() {
  return {
    id: 'STU9', registration_number: 'STU9', name: 'Portal Student', email: 'portal@iter.edu',
    role: 'student', department: 'CSE', year: 3, section: 'A', is_active: true,
    portalRegistrationNumber: 'REG9',
    portalConnected: true,
    portalProvider: 'soa',
    isVerified: true,
    portalData: {
      provider: 'soa',
      dataSource: 'cached_soa_import',
      fetchedAt: '2025-02-01T00:00:00.000Z',
      profile: { registrationNumber: 'REG9', studentName: 'Portal Student' },
      attendance: {
        records: [
          { subject: 'Portal Maths', subjectCode: 'PM101', attendedClasses: 9, totalClasses: 10, percentage: 90, teacher: 'Portal Teacher' },
          { subject: 'Portal Physics', subjectCode: 'PP101', attendedClasses: 6, totalClasses: 10, percentage: 60, teacher: 'Portal Teacher' }
        ],
        summary: [
          { subject: 'Portal Maths', subject_code: 'PM101', present_count: 9, total_classes: 10, percentage: 90 },
          { subject: 'Portal Physics', subject_code: 'PP101', present_count: 6, total_classes: 10, percentage: 60 }
        ],
        overall: { presentClasses: 15, totalClasses: 20, percentage: 75 }
      },
      marks: {
        records: [
          { subject: 'Portal Maths', subjectCode: 'PM101', examType: 'Midterm', marksObtained: 42, totalMarks: 50, grade: 'A', credits: 4, semester: 3, publishedAt: '2025-02-10' },
          { subject: 'Portal Physics', subjectCode: 'PP101', examType: 'Midterm', marksObtained: 30, totalMarks: 50, grade: 'C', credits: 4, semester: 3, publishedAt: '2025-02-10' }
        ],
        summary: [
          { subject: 'Portal Maths', exam_type: 'Midterm', avg_marks: 42, avg_total: 50 },
          { subject: 'Portal Physics', exam_type: 'Midterm', avg_marks: 30, avg_total: 50 }
        ],
        cgpa: 7.2
      },
      semesterResults: [
        { semester: 3, sgpa: 7.2, courseCredits: 8, pointsSecured: 57.6, earnedCredits: 8, cgpa: 7.2 }
      ]
    }
  };
}

// Claims the portal registration number at the top level (client-claimed
// at open registration) with no server-written portal marker. This must
// never unlock STU9's snapshot.
const IMPOSTOR_STUDENT = {
  id: 'STU10', registration_number: 'REG9', name: 'Claimed Reg Student', email: 'claim@iter.edu',
  role: 'student', department: 'CSE', year: 3, section: 'A', is_active: true
};

const TITLES = {
  lab: 'Dashboard Lab Report',
  tutorial: 'Dashboard Tutorial Sheet',
  recent: 'Dashboard Recent Deadline',
  old: 'Dashboard Old Deadline',
  otherYear: 'Dashboard Other Year Task',
  closed: 'Dashboard Closed Task',
  hackNight: 'Dashboard Hack Night',
  pastEvent: 'Dashboard Past Event',
  cancelledEvent: 'Dashboard Cancelled Event'
};

// STU1 firebase-tier attendance specs. 'late' counts as attended, which
// the Chemistry row (present + late + absent = 2/3) pins down.
const ATTENDANCE_SPECS_STU1 = [
  { subject: 'Maths', statuses: ['present', 'present', 'present', 'present', 'present', 'present', 'present', 'present', 'late', 'absent'] },
  { subject: 'Physics', statuses: ['present', 'present', 'present', 'present', 'present', 'late', 'absent', 'absent', 'absent', 'absent'] },
  { subject: 'Chemistry', statuses: ['present', 'late', 'absent'] }
];
const ATTENDANCE_SPECS_STU2 = [
  { subject: 'Chemistry', statuses: ['present', 'present', 'present', 'present'] }
];

function expectedSummary(specs) {
  return specs.map(({ subject, statuses }) => {
    const presentCount = statuses.filter((s) => s === 'present' || s === 'late').length;
    return {
      subject, total_classes: statuses.length, present_count: presentCount,
      percentage: pct2(presentCount, statuses.length)
    };
  });
}

function bySubject(rows) {
  return Object.fromEntries(rows.map((row) => [row.subject, row]));
}

// Every bunk-plan row must agree with the planner oracle for its own
// counts at the threshold the handler echoes back.
function expectBunkMatchesOracle(subjects, threshold) {
  for (const subject of subjects) {
    const oracle = planAttendance({ attended: subject.attended, held: subject.total }, threshold);
    expect(subject.canMiss).toBe(oracle.canMiss);
    expect(subject.recoverNeeded).toBe(oracle.recoverNeeded);
    expect(subject.percentage).toBe(oracle.percent);
  }
}

describe('student dashboard end-to-end flow', () => {
  let api;
  let tokens;

  beforeAll(() => {
    api = startHarness('/api/attendance', attendanceRouter, {
      extraRoutes: [
        { path: '/api/marks', router: marksRouter },
        { path: '/api/assignments', router: assignmentRouter },
        { path: '/api/events', router: eventRouter },
        { path: '/api/agenda', router: agendaRouter }
      ]
    });
    tokens = {
      student: tokenFor(USERS.student), // STU1, CSE year 3
      student2: tokenFor(USERS.student2), // STU2, same class as STU1
      otherClass: tokenFor(OTHER_CLASS_STUDENT), // STU3, ECE year 2
      portal: tokenFor(portalStudentUser()), // STU9, portal snapshot owner
      impostor: tokenFor(IMPOSTOR_STUDENT) // STU10, claims REG9 top-level only
    };
  });

  afterAll(() => api.close());

  beforeEach(async () => {
    firebase.__reset();
    guard.clearLiveUserCache();
    await cacheService.flush().catch(() => {});
    Object.values(USERS).forEach((user) => firebase.__seed('users', user.id, user));
    firebase.__seed('users', OTHER_CLASS_STUDENT.id, OTHER_CLASS_STUDENT);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  function seedAttendance(studentId, specs) {
    specs.forEach(({ subject, statuses }) => {
      statuses.forEach((status, index) => {
        firebase.__seed('attendance', `${studentId}-${subject}-${index}`, {
          student_id: studentId, subject, status,
          date: `2025-02-${String(index + 1).padStart(2, '0')}`,
          department: 'CSE', year: 3, section: 'A'
        });
      });
    });
  }

  function seedDashboard() {
    seedAttendance('STU1', ATTENDANCE_SPECS_STU1);
    seedAttendance('STU2', ATTENDANCE_SPECS_STU2);

    const marksStu1 = [
      { subject: 'Maths', exam_type: 'Quiz', marks_obtained: 18, total_marks: 20, exam_date: '2025-02-20' },
      { subject: 'Maths', exam_type: 'Midterm', marks_obtained: 42, total_marks: 50, exam_date: '2025-02-15' },
      { subject: 'Physics', exam_type: 'Midterm', marks_obtained: 30, total_marks: 50, exam_date: '2025-02-10' },
      { subject: 'Chemistry', exam_type: 'Midterm', marks_obtained: 35, total_marks: 50, exam_date: '2025-02-05' }
    ];
    marksStu1.forEach((row, index) => {
      firebase.__seed('marks', `stu1-mark-${index}`, {
        ...row, student_id: 'STU1', semester: 3, department: 'CSE', year: 3, section: 'A'
      });
    });
    firebase.__seed('marks', 'stu2-mark-0', {
      student_id: 'STU2', subject: 'Chemistry', exam_type: 'Midterm',
      marks_obtained: 40, total_marks: 50, exam_date: '2025-02-10',
      semester: 3, department: 'CSE', year: 3, section: 'A'
    });

    const deadlines = {
      lab: inHours(48),
      tutorial: inHours(24),
      recent: inHours(-1), // inside the agenda 12h grace window
      old: inHours(-48), // outside it: listed for the student, not on the agenda
      otherYear: inHours(12),
      closed: inHours(6)
    };
    const seedAssignment = (id, title, deadline, overrides = {}) => firebase.__seed('assignments', id, {
      title, subject: 'Physics', department: 'CSE', year: 3, total_marks: 20,
      deadline, is_active: true, created_by: 'TCH1', ...overrides
    });
    seedAssignment('dash-assign-lab', TITLES.lab, deadlines.lab);
    seedAssignment('dash-assign-tutorial', TITLES.tutorial, deadlines.tutorial);
    seedAssignment('dash-assign-recent', TITLES.recent, deadlines.recent);
    seedAssignment('dash-assign-old', TITLES.old, deadlines.old);
    seedAssignment('dash-assign-other-year', TITLES.otherYear, deadlines.otherYear, { year: 2 });
    seedAssignment('dash-assign-closed', TITLES.closed, deadlines.closed, { is_active: false });
    // STU1 has submitted the lab report; nobody else has submitted anything.
    firebase.__seed('assignment_submissions', 'dash-sub-stu1-lab', {
      assignment_id: 'dash-assign-lab', student_id: 'STU1', status: 'submitted',
      is_late: false, submission_text: 'lab work', submitted_at: new Date().toISOString()
    });

    firebase.__seed('events', 'dash-event-hack', {
      title: TITLES.hackNight, event_date: isoDay(7), event_time: '18:30',
      location: 'Lab 2', category: 'Technical', is_active: true,
      registration_count: 1, created_by: 'TCH1'
    });
    firebase.__seed('events', 'dash-event-past', {
      title: TITLES.pastEvent, event_date: isoDay(-2), event_time: '10:00',
      is_active: true, registration_count: 0, created_by: 'TCH1'
    });
    firebase.__seed('events', 'dash-event-cancelled', {
      title: TITLES.cancelledEvent, event_date: isoDay(3), event_time: '10:00',
      is_active: false, registration_count: 0, created_by: 'TCH1'
    });
    firebase.__seed('event_registrations', 'dash-reg-stu1-hack', {
      event_id: 'dash-event-hack', user_id: 'STU1', registered_at: new Date().toISOString()
    });

    return { marksStu1, deadlines };
  }

  describe('firebase-tier dashboard lifecycle', () => {
    let seeded;

    beforeEach(() => {
      seeded = seedDashboard();
    });

    test('combined dashboard endpoints agree with independently computed seed values', async () => {
      // --- attendance: % recomputed from the seeded rows themselves ---
      const attendance = await api.get('/api/attendance/student/STU1', { token: tokens.student });
      expect(attendance.status).toBe(200);
      expect(attendance.body.data.source).toBe('firebase');
      expect(attendance.body.data.records).toHaveLength(23);
      expect(attendance.body.data.records.every((r) => r.student_id === 'STU1')).toBe(true);

      const expectedAtt = expectedSummary(ATTENDANCE_SPECS_STU1);
      const sortedActual = [...attendance.body.data.summary].sort((a, b) => a.subject.localeCompare(b.subject));
      const sortedExpected = [...expectedAtt].sort((a, b) => a.subject.localeCompare(b.subject));
      expect(sortedActual).toEqual(sortedExpected);
      expect(bySubject(attendance.body.data.summary).Chemistry)
        .toMatchObject({ present_count: 2, total_classes: 3, percentage: 66.67 });

      const totalPresent = expectedAtt.reduce((sum, s) => sum + s.present_count, 0);
      const totalClasses = expectedAtt.reduce((sum, s) => sum + s.total_classes, 0);
      const overallPct = pct2(totalPresent, totalClasses); // 17/23

      // --- marks: CGPA recomputed from the seeded mark rows ---
      const marks = await api.get('/api/marks/student/STU1', { token: tokens.student });
      expect(marks.status).toBe(200);
      expect(marks.body.data.source).toBe('firebase');
      expect(marks.body.data.marks).toHaveLength(4);
      expect(marks.body.data.marks.every((m) => m.student_id === 'STU1')).toBe(true);
      const expectedCgpa = Number((
        seeded.marksStu1.reduce((sum, m) => sum + (m.marks_obtained / m.total_marks) * 10, 0)
        / seeded.marksStu1.length
      ).toFixed(2));
      expect(expectedCgpa).toBe(7.6);
      expect(marks.body.data.cgpa).toBe(expectedCgpa);
      // Server semantics: semester credits = distinct subject count (3).
      expect(marks.body.data.semesterResults).toEqual([{ semester: 3, sgpa: 7.6, credits: 3 }]);

      const marksByKey = Object.fromEntries(
        marks.body.data.summary.map((s) => [`${s.subject}::${s.exam_type}`, s])
      );
      expect(marksByKey).toEqual({
        'Maths::Quiz': { subject: 'Maths', exam_type: 'Quiz', avg_marks: 18, avg_total: 20 },
        'Maths::Midterm': { subject: 'Maths', exam_type: 'Midterm', avg_marks: 42, avg_total: 50 },
        'Physics::Midterm': { subject: 'Physics', exam_type: 'Midterm', avg_marks: 30, avg_total: 50 },
        'Chemistry::Midterm': { subject: 'Chemistry', exam_type: 'Midterm', avg_marks: 35, avg_total: 50 }
      });

      // The dashboard charts read both summaries: same subject set.
      expect(new Set(marks.body.data.marks.map((m) => m.subject)))
        .toEqual(new Set(attendance.body.data.summary.map((s) => s.subject)));

      // --- assignments for the student's class ---
      const assignments = await api.get('/api/assignments/student', { token: tokens.student });
      expect(assignments.status).toBe(200);
      const assignmentsByTitle = Object.fromEntries(assignments.body.data.map((a) => [a.title, a]));
      expect(Object.keys(assignmentsByTitle).sort()).toEqual(
        [TITLES.lab, TITLES.tutorial, TITLES.recent, TITLES.old].sort()
      );
      expect(assignmentsByTitle[TITLES.lab].submission_status).toBe('submitted');
      expect(assignmentsByTitle[TITLES.tutorial].submission_status).toBeNull();
      expect(assignmentsByTitle[TITLES.old].is_overdue).toBe(true);
      expect(assignmentsByTitle[TITLES.recent].is_overdue).toBe(true);
      expect(assignmentsByTitle[TITLES.tutorial].is_overdue).toBe(false);
      // Client pending count: unsubmitted class work.
      const pendingCount = assignments.body.data.filter((a) => !a.submission_status).length;
      expect(pendingCount).toBe(3);

      // --- events: shared list, personal registration flag ---
      const events = await api.get('/api/events', { token: tokens.student });
      expect(events.status).toBe(200);
      const eventsByTitle = Object.fromEntries(events.body.data.map((e) => [e.title, e]));
      expect(eventsByTitle[TITLES.hackNight]).toMatchObject({ is_registered: true, registration_count: 1 });
      expect(eventsByTitle[TITLES.pastEvent].is_registered).toBe(false);
      expect(eventsByTitle[TITLES.cancelledEvent]).toBeUndefined();
      // Client "coming up" count: active events dated today or later.
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const upcoming = events.body.data.filter((e) => {
        const d = new Date(e.event_date); d.setHours(0, 0, 0, 0); return d >= today;
      });
      expect(upcoming.map((e) => e.title)).toEqual([TITLES.hackNight]);

      // --- bunk budget: oracle + cross-endpoint overall consistency ---
      const bunk = await api.get('/api/attendance/bunk-plan?threshold=75', { token: tokens.student });
      expect(bunk.status).toBe(200);
      expect(bunk.body.threshold).toBe(75);
      expectBunkMatchesOracle(bunk.body.subjects, bunk.body.threshold);
      const bunkBySubject = bySubject(bunk.body.subjects);
      expect(bunkBySubject.Maths).toMatchObject({ attended: 9, total: 10, canMiss: 2, recoverNeeded: 0 });
      expect(bunkBySubject.Physics).toMatchObject({ attended: 6, total: 10, canMiss: 0, recoverNeeded: 6 });
      expect(bunkBySubject.Chemistry).toMatchObject({ attended: 2, total: 3, canMiss: 0, recoverNeeded: 1 });
      expect(bunk.body.overallPercentage).toBe(overallPct);

      // --- agenda / deadlines strip ---
      const agenda = await api.get('/api/agenda', { token: tokens.student });
      expect(agenda.status).toBe(200);
      const items = agenda.body.items;
      expect(items.map((i) => i.title)).toEqual([
        TITLES.recent, TITLES.tutorial, TITLES.lab, TITLES.hackNight
      ]);
      const dueAts = items.map((i) => i.dueAt);
      expect([...dueAts].sort()).toEqual(dueAts); // dueAt ascending
      const assignmentItem = (id) => items.find((i) => i.type === 'assignment' && i.id === id);
      expect(assignmentItem('dash-assign-tutorial').dueAt).toBe(seeded.deadlines.tutorial);
      expect(assignmentItem('dash-assign-lab').dueAt).toBe(seeded.deadlines.lab);
      expect(assignmentItem('dash-assign-recent').dueAt).toBe(seeded.deadlines.recent);
      // Excluded: past the grace window, another year's, closed, cancelled/past events.
      expect(assignmentItem('dash-assign-old')).toBeUndefined();
      expect(items.some((i) => i.id === 'dash-assign-other-year')).toBe(false);
      expect(items.some((i) => i.id === 'dash-assign-closed')).toBe(false);
      expect(items.some((i) => i.id === 'dash-event-past')).toBe(false);
      expect(items.some((i) => i.id === 'dash-event-cancelled')).toBe(false);
      const eventItem = items.find((i) => i.type === 'event');
      expect(eventItem.title).toBe(TITLES.hackNight);
      expect(Date.parse(eventItem.dueAt)).toBeGreaterThan(Date.now());
    });

    test('bunk-plan matches the planner oracle across thresholds', async () => {
      const atDefault = await api.get('/api/attendance/bunk-plan', { token: tokens.student });
      expect(atDefault.body.threshold).toBe(75);
      expectBunkMatchesOracle(atDefault.body.subjects, 75);

      const at80 = await api.get('/api/attendance/bunk-plan?threshold=80', { token: tokens.student });
      expect(at80.status).toBe(200);
      expect(at80.body.threshold).toBe(80);
      expectBunkMatchesOracle(at80.body.subjects, 80);
      const at80BySubject = bySubject(at80.body.subjects);
      expect(at80BySubject.Maths).toMatchObject({ canMiss: 1, recoverNeeded: 0 });
      expect(at80BySubject.Physics).toMatchObject({ canMiss: 0, recoverNeeded: 10 });

      const at100 = await api.get('/api/attendance/bunk-plan?threshold=100', { token: tokens.student });
      expect(at100.status).toBe(200);
      expectBunkMatchesOracle(at100.body.subjects, 100);
      // Unrecoverable at a 100% target after a miss: null, never Infinity/0.
      expect(at100.body.subjects.every((s) => s.recoverNeeded === null && s.canMiss === 0)).toBe(true);

      const invalid = await api.get('/api/attendance/bunk-plan?threshold=abc', { token: tokens.student });
      expect(invalid.status).toBe(200);
      expect(invalid.body.threshold).toBe(75);
      expect(invalid.body.subjects).toEqual(atDefault.body.subjects);
    });

    test('cross-student isolation: STU2 gets own data, never STU1\'s', async () => {
      const att = await api.get('/api/attendance/student/STU2', { token: tokens.student2 });
      expect(att.body.data.summary).toEqual(expectedSummary(ATTENDANCE_SPECS_STU2));
      expect((await api.get('/api/attendance/student/STU1', { token: tokens.student2 })).status).toBe(403);

      const marks = await api.get('/api/marks/student/STU2', { token: tokens.student2 });
      expect(marks.body.data.marks).toHaveLength(1);
      expect(marks.body.data.cgpa).toBe(8);
      expect((await api.get('/api/marks/student/STU1', { token: tokens.student2 })).status).toBe(403);

      const bunk = await api.get('/api/attendance/bunk-plan?threshold=75', { token: tokens.student2 });
      expect(bunk.body.subjects).toHaveLength(1);
      expect(bunk.body.subjects[0]).toMatchObject({ subject: 'Chemistry', attended: 4, total: 4, canMiss: 1, recoverNeeded: 0 });
      expectBunkMatchesOracle(bunk.body.subjects, 75);
      expect(bunk.body.overallPercentage).toBe(100);

      // Same class, so the assignment list is shared — but STU1's
      // submission is not: STU2 sees it as unsubmitted.
      const assignments = await api.get('/api/assignments/student', { token: tokens.student2 });
      const lab = assignments.body.data.find((a) => a.title === TITLES.lab);
      expect(lab.submission_status).toBeNull();
      expect(assignments.body.data.filter((a) => !a.submission_status)).toHaveLength(4);

      // Events list is shared; the registration flag is personal.
      const events = await api.get('/api/events', { token: tokens.student2 });
      expect(events.body.data.find((e) => e.title === TITLES.hackNight).is_registered).toBe(false);

      // Agenda deadlines are class-scoped, so STU2 sees the same ones.
      const agenda = await api.get('/api/agenda', { token: tokens.student2 });
      expect(agenda.body.items.some((i) => i.id === 'dash-assign-tutorial')).toBe(true);
    });

    test('other-class student: no class assignments or agenda deadlines, empty own tiers', async () => {
      const assignments = await api.get('/api/assignments/student', { token: tokens.otherClass });
      expect(assignments.status).toBe(200);
      expect(assignments.body.data).toEqual([]);

      const agenda = await api.get('/api/agenda', { token: tokens.otherClass });
      expect(agenda.body.items.filter((i) => i.type === 'assignment')).toEqual([]);
      // Events are global, so the agenda still carries the event deadline.
      expect(agenda.body.items.some((i) => i.type === 'event' && i.title === TITLES.hackNight)).toBe(true);

      const att = await api.get('/api/attendance/student/STU3', { token: tokens.otherClass });
      expect(att.body.data).toMatchObject({ source: 'none', summary: [], records: [] });

      const marks = await api.get('/api/marks/student/STU3', { token: tokens.otherClass });
      expect(marks.body.data).toMatchObject({ source: 'none', marks: [], summary: [], cgpa: null });

      const bunk = await api.get('/api/attendance/bunk-plan?threshold=75', { token: tokens.otherClass });
      expect(bunk.body).toMatchObject({ threshold: 75, subjects: [], overallPercentage: 0 });
    });

    test('dashboard endpoints require auth; the events list is public without organiser ids', async () => {
      expect((await api.get('/api/attendance/student/STU1')).status).toBe(401);
      expect((await api.get('/api/marks/student/STU1')).status).toBe(401);
      expect((await api.get('/api/assignments/student')).status).toBe(401);
      expect((await api.get('/api/agenda')).status).toBe(401);
      expect((await api.get('/api/attendance/bunk-plan')).status).toBe(401);

      const anon = await api.get('/api/events');
      expect(anon.status).toBe(200);
      expect(anon.body.data.length).toBeGreaterThan(0);
      expect(anon.body.data.every((e) => e.created_by === undefined)).toBe(true);
      expect(anon.body.data.find((e) => e.title === TITLES.hackNight).is_registered).toBeUndefined();
    });
  });

  describe('portal-snapshot student (soa_import tier)', () => {
    beforeEach(() => {
      firebase.__seed('users', 'STU9', portalStudentUser());
      // Deliberately no firebase attendance/marks rows for STU9.
    });

    test('owner reads portal-derived attendance, marks and bunk-plan', async () => {
      const att = await api.get('/api/attendance/student/STU9', { token: tokens.portal });
      expect(att.status).toBe(200);
      expect(att.body.data.source).toBe('soa_import');
      expect([...att.body.data.summary].sort((a, b) => a.subject.localeCompare(b.subject))).toEqual([
        { subject: 'Portal Maths', subject_code: 'PM101', present_count: 9, total_classes: 10, percentage: 90 },
        { subject: 'Portal Physics', subject_code: 'PP101', present_count: 6, total_classes: 10, percentage: 60 }
      ]);
      const attBySubject = Object.fromEntries(att.body.data.records.map((r) => [r.subject, r]));
      expect(attBySubject['Portal Maths']).toMatchObject({
        student_id: 'REG9', attended_classes: 9, total_classes: 10, percentage: 90, status: null, date: null
      });

      const marks = await api.get('/api/marks/student/STU9', { token: tokens.portal });
      expect(marks.status).toBe(200);
      expect(marks.body.data.source).toBe('soa_import');
      expect(marks.body.data.cgpa).toBe(7.2);
      expect(marks.body.data.marks).toHaveLength(2);
      expect(marks.body.data.marks.find((m) => m.subject === 'Portal Maths')).toMatchObject({
        student_id: 'REG9', exam_type: 'Midterm', marks_obtained: 42, total_marks: 50
      });
      expect(marks.body.data.summary).toHaveLength(2);
      expect(marks.body.data.semesterResults).toHaveLength(1);
      expect(marks.body.data.semesterResults[0]).toMatchObject({ semester: 3, sgpa: 7.2 });

      const bunk = await api.get('/api/attendance/bunk-plan?threshold=75', { token: tokens.portal });
      expect(bunk.status).toBe(200);
      expectBunkMatchesOracle(bunk.body.subjects, 75);
      const bunkBySubject = bySubject(bunk.body.subjects);
      expect(bunkBySubject['Portal Maths']).toMatchObject({ attended: 9, total: 10, canMiss: 2, recoverNeeded: 0 });
      expect(bunkBySubject['Portal Physics']).toMatchObject({ attended: 6, total: 10, canMiss: 0, recoverNeeded: 6 });
      expect(bunk.body.overallPercentage).toBe(75);

      // Direct other-student reads stay 403 in both directions.
      expect((await api.get('/api/attendance/student/STU1', { token: tokens.portal })).status).toBe(403);
      expect((await api.get('/api/marks/student/STU1', { token: tokens.portal })).status).toBe(403);
      expect((await api.get('/api/attendance/student/STU9', { token: tokens.student })).status).toBe(403);
      expect((await api.get('/api/marks/student/STU9', { token: tokens.student })).status).toBe(403);
    });

    test('a student without a portal marker does not inherit the snapshot', async () => {
      const att = await api.get('/api/attendance/student/STU1', { token: tokens.student });
      expect(att.body.data).toMatchObject({ source: 'none', summary: [], records: [] });

      const marks = await api.get('/api/marks/student/STU1', { token: tokens.student });
      expect(marks.body.data).toMatchObject({ source: 'none', marks: [], summary: [], cgpa: null });

      const bunk = await api.get('/api/attendance/bunk-plan?threshold=75', { token: tokens.student });
      expect(bunk.body.subjects).toEqual([]);
      expect(bunk.body.overallPercentage).toBe(0);
    });

    test('a client-claimed registration number alone does not unlock the portal snapshot', async () => {
      firebase.__seed('users', IMPOSTOR_STUDENT.id, IMPOSTOR_STUDENT);

      // Reading by the claimed registration number resolves to the
      // caller's own verified id (STU10), which has no portal marker:
      // the snapshot must not leak through the registration-number alias.
      const attByClaim = await api.get('/api/attendance/student/REG9', { token: tokens.impostor });
      expect(attByClaim.status).toBe(200);
      expect(attByClaim.body.data).toMatchObject({ source: 'none', summary: [], records: [] });
      expect(JSON.stringify(attByClaim.body)).not.toContain('Portal Maths');

      const marksByClaim = await api.get('/api/marks/student/REG9', { token: tokens.impostor });
      expect(marksByClaim.status).toBe(200);
      expect(marksByClaim.body.data).toMatchObject({ source: 'none', marks: [], summary: [], cgpa: null });
      expect(JSON.stringify(marksByClaim.body)).not.toContain('Portal Maths');

      const attOwn = await api.get('/api/attendance/student/STU10', { token: tokens.impostor });
      expect(attOwn.body.data).toMatchObject({ source: 'none', summary: [] });

      expect((await api.get('/api/attendance/student/STU9', { token: tokens.impostor })).status).toBe(403);
      expect((await api.get('/api/marks/student/STU9', { token: tokens.impostor })).status).toBe(403);
    });
  });
});
