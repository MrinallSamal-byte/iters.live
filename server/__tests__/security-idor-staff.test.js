/** @jest-environment node */

// Security deep-pass (staff slice): cross-teacher IDOR attempts, student
// escalation into teacher/admin endpoints, mass-assignment through bodies
// that name someone else, and department-scope checks on bulk/calendar.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());
jest.mock('../services/soa-data.service', () => ({
  getPortalSnapshotForUser: jest.fn().mockResolvedValue({ normalizedData: { timetable: [] } }),
  buildAttendanceRouteData: jest.fn().mockResolvedValue({}),
  buildMarksRouteData: jest.fn().mockResolvedValue({})
}));

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const cacheService = require('../services/cache.service');
const adminRouter = require('../routes/admin.routes');
const teacherRouter = require('../routes/teacher.routes');
const questionBankRouter = require('../routes/question-bank.routes');
const rubricRouter = require('../routes/rubric.routes');
const clubsRouter = require('../routes/clubs.routes');
const eventRouter = require('../routes/event.routes');
const forumRouter = require('../routes/forum.routes');
const pyqRouter = require('../routes/pyq.routes');
const calendarRouter = require('../routes/calendar.routes');
const bulkRouter = require('../routes/bulk.routes');
const hostelRouter = require('../routes/hostel.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

const ECE_STUDENT = { id: 'ECE1', registration_number: 'ECE1', name: 'Ece Student', email: 'ece1@iter.edu', role: 'student', department: 'ECE', year: 3, section: 'A', is_active: true };
const NO_DEPT_TEACHER = { id: 'TCH9', registration_number: 'TCH9', name: 'No Dept Teacher', email: 't9@iter.edu', role: 'teacher', is_active: true };
const NUMERIC_TEACHER = { id: '7777', registration_number: '7777', name: 'Numeric Teacher', email: 'num@iter.edu', role: 'teacher', department: 'CSE', is_active: true };
const NUMERIC_STUDENT = { id: '4242', registration_number: '4242', name: 'Numeric Author', email: '4242@iter.edu', role: 'student', department: 'CSE', year: 3, section: 'A', is_active: true };
const NO_DEPT_STUDENT = { id: 'STUX', registration_number: 'STUX', name: 'No Dept Student', email: 'x@iter.edu', role: 'student', year: 3, section: 'A', is_active: true };

const ALL_USERS = [...Object.values(USERS), ECE_STUDENT, NO_DEPT_TEACHER, NUMERIC_TEACHER, NUMERIC_STUDENT, NO_DEPT_STUDENT];

function bulkMultipart(fileName, content) {
  const boundary = '----iterStaffBoundary';
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: text/csv\r\n\r\n`;
  const body = Buffer.concat([Buffer.from(head), Buffer.from(content), Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return { body, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length } };
}

describe('staff IDOR / escalation deep-pass', () => {
  let adminApi;
  let teacherApi;
  let qbApi;
  let rubricApi;
  let clubsApi;
  let eventsApi;
  let forumApi;
  let pyqApi;
  let calendarApi;
  let bulkApi;
  let hostelApi;
  let tokens;

  beforeAll(() => {
    adminApi = startHarness('/api/admin', adminRouter);
    teacherApi = startHarness('/api/teacher', teacherRouter);
    qbApi = startHarness('/api/question-bank', questionBankRouter);
    rubricApi = startHarness('/api/rubrics', rubricRouter);
    clubsApi = startHarness('/api/clubs', clubsRouter);
    eventsApi = startHarness('/api/events', eventRouter);
    forumApi = startHarness('/api/forum', forumRouter);
    pyqApi = startHarness('/api/pyq', pyqRouter);
    calendarApi = startHarness('/api/calendar.ics', calendarRouter);
    bulkApi = startHarness('/api/bulk', bulkRouter);
    hostelApi = startHarness('/api/hostel', hostelRouter);
    tokens = {
      student: tokenFor(USERS.student),
      student2: tokenFor(USERS.student2),
      eceStudent: tokenFor(ECE_STUDENT),
      teacher: tokenFor(USERS.teacher),
      teacher2: tokenFor(USERS.teacher2),
      noDeptTeacher: tokenFor(NO_DEPT_TEACHER),
      numericTeacher: tokenFor(NUMERIC_TEACHER),
      numericStudent: tokenFor(NUMERIC_STUDENT),
      noDeptStudent: tokenFor(NO_DEPT_STUDENT),
      admin: tokenFor(USERS.admin)
    };
  });

  afterAll(async () => {
    await Promise.all([
      adminApi.close(), teacherApi.close(), qbApi.close(), rubricApi.close(), clubsApi.close(),
      eventsApi.close(), forumApi.close(), pyqApi.close(), calendarApi.close(), bulkApi.close(),
      hostelApi.close()
    ]);
  });

  beforeEach(async () => {
    firebase.__reset();
    guard.clearLiveUserCache();
    await cacheService.flush().catch(() => {});
    ALL_USERS.forEach((user) => firebase.__seed('users', user.id, user));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  describe('admin endpoints: route guard is the first line (mass-assignment attempts)', () => {
    test('a teacher cannot promote anyone, deactivate anyone, create users, or export the directory', async () => {
      const promote = await adminApi.patch('/api/admin/users/STU1', { role: 'admin' }, { token: tokens.teacher });
      expect(promote.status).toBe(403);
      expect(firebase.__read('users', 'STU1').role).toBe('student');

      const deactivate = await adminApi.patch('/api/admin/users/STU1/status', { isActive: false }, { token: tokens.teacher });
      expect(deactivate.status).toBe(403);
      expect(firebase.__read('users', 'STU1').is_active).toBe(true);

      const create = await adminApi.post('/api/admin/users', {
        name: 'Sneaky', registration_number: 'NEWBAD', email: 'bad@iter.edu', password: 'longenough1', role: 'admin'
      }, { token: tokens.teacher });
      expect(create.status).toBe(403);
      expect(firebase.__read('users', 'NEWBAD')).toBeUndefined();

      const asStudent = await adminApi.post('/api/admin/users', {
        name: 'Sneaky', registration_number: 'NEWBAD2', email: 'bad2@iter.edu', password: 'longenough1', role: 'admin'
      }, { token: tokens.student });
      expect(asStudent.status).toBe(403);
      expect(firebase.__read('users', 'NEWBAD2')).toBeUndefined();

      const csv = await adminApi.get('/api/admin/users?format=csv', { token: tokens.teacher, raw: true });
      expect(csv.status).toBe(403);
      expect(csv.text).not.toContain('asha@iter.edu');
    });
  });

  describe('teacher routes', () => {
    test('a teacher without a department gets no institution-wide student data in /stats (only own pending count)', async () => {
      firebase.__seed('assignments', 'mine9', { title: 'Mine', created_by: 'TCH9' });
      firebase.__seed('assignments', 'theirs', { title: 'Theirs', created_by: 'TCH1' });
      firebase.__seed('assignment_submissions', 's1', { assignment_id: 'mine9', student_id: 'STU1', status: 'submitted' });
      firebase.__seed('assignment_submissions', 's2', { assignment_id: 'theirs', student_id: 'STU1', status: 'submitted' });
      firebase.__seed('attendance', 'a1', { student_id: 'STU1', status: 'present', date: '2025-01-01', department: 'CSE' });
      firebase.__seed('marks', 'm1', { student_id: 'STU1', marks_obtained: 80, total_marks: 100, department: 'CSE' });

      const res = await teacherApi.get('/api/teacher/stats', { token: tokens.noDeptTeacher });
      expect(res.status).toBe(200);
      expect(res.body.stats.totalStudents).toBe(0);
      expect(res.body.stats.classAverage).toBe(0);
      expect(res.body.stats.avgAttendance).toBe(0);
      expect(res.body.stats.pendingSubmissions).toBe(1);

      const cse = await teacherApi.get('/api/teacher/stats', { token: tokens.teacher });
      // CSE students only: STU1, STU2 and the numeric-id CSE student from the
      // shared seed — not ECE1 and not the department-less student.
      expect(cse.body.stats.totalStudents).toBe(3);
    });

    test('students are refused from teacher submissions/rubrics; a teacher lists only their own rubrics', async () => {
      expect((await teacherApi.get('/api/teacher/submissions', { token: tokens.student })).status).toBe(403);
      expect((await teacherApi.get('/api/teacher/rubrics', { token: tokens.student })).status).toBe(403);

      firebase.__seed('rubrics', 'r-mine', { teacher_id: 'TCH1', name: 'Mine', criteria: [] });
      firebase.__seed('rubrics', 'r-other', { teacher_id: 'TCH2', name: 'Other', criteria: [] });
      const list = await teacherApi.get('/api/teacher/rubrics', { token: tokens.teacher });
      expect(list.body.rubrics.map((row) => row.name)).toEqual(['Mine']);
    });
  });

  describe('question bank ownership', () => {
    beforeEach(() => {
      firebase.__seed('question_bank', 'q1', {
        teacher_id: 'TCH1', subject_id: 1, question_text: 'Q?', question_type: 'mcq',
        difficulty: 'easy', marks: 2, correct_answer: '4', created_at: '2025-01-01T00:00:00.000Z'
      });
    });

    test('another teacher cannot edit or delete the question; a student cannot create or import', async () => {
      const put = await qbApi.put('/api/question-bank/q1', { question_text: 'Hijacked' }, { token: tokens.teacher2 });
      expect(put.status).toBe(403);
      expect(firebase.__read('question_bank', 'q1').question_text).toBe('Q?');

      const del = await qbApi.delete('/api/question-bank/q1', { token: tokens.teacher2 });
      expect(del.status).toBe(403);
      expect(firebase.__read('question_bank', 'q1')).toBeDefined();

      const create = await qbApi.post('/api/question-bank', {
        subject_id: 1, question_text: 'X', question_type: 'mcq', difficulty: 'easy'
      }, { token: tokens.student });
      expect(create.status).toBe(403);

      expect((await qbApi.post('/api/question-bank/import', {}, { token: tokens.student })).status).toBe(403);
    });

    test('ownership compares ids textually: a numeric legacy teacher_id still matches its owner (and only its owner)', async () => {
      firebase.__seed('question_bank', 'q-num', {
        teacher_id: 7777, subject_id: 1, question_text: 'Legacy?', question_type: 'mcq',
        difficulty: 'easy', marks: 1, created_at: '2025-01-01T00:00:00.000Z'
      });

      expect((await qbApi.get('/api/question-bank/q-num', { token: tokens.numericTeacher })).status).toBe(200);
      const put = await qbApi.put('/api/question-bank/q-num', { question_text: 'Edited by owner' }, { token: tokens.numericTeacher });
      expect(put.status).toBe(200);
      expect(firebase.__read('question_bank', 'q-num').question_text).toBe('Edited by owner');

      expect((await qbApi.put('/api/question-bank/q-num', { question_text: 'Hijack' }, { token: tokens.teacher })).status).toBe(403);
      expect(firebase.__read('question_bank', 'q-num').question_text).toBe('Edited by owner');
    });
  });

  describe('rubric read scope', () => {
    beforeEach(() => {
      firebase.__seed('assignments', 'asg1', {
        title: 'Essay', created_by: 'TCH1', department: 'CSE', year: 3, is_active: true
      });
      firebase.__seed('rubrics', 'rub1', {
        assignment_id: 'asg1', created_by: 'TCH1', name: 'Essay rubric',
        criteria: [{ name: 'Clarity', points: 5 }], created_at: '2025-01-01T00:00:00.000Z'
      });
    });

    test('owner, same-class student and admin can read; another teacher and another department\'s student cannot', async () => {
      expect((await rubricApi.get('/api/rubrics/asg1', { token: tokens.teacher })).status).toBe(200);
      expect((await rubricApi.get('/api/rubrics/asg1', { token: tokens.student })).status).toBe(200);
      expect((await rubricApi.get('/api/rubrics/asg1', { token: tokens.admin })).status).toBe(200);

      const otherTeacher = await rubricApi.get('/api/rubrics/asg1', { token: tokens.teacher2 });
      expect(otherTeacher.status).toBe(404);

      const otherDept = await rubricApi.get('/api/rubrics/asg1', { token: tokens.eceStudent });
      expect(otherDept.status).toBe(404);
      expect(JSON.stringify(otherDept.body)).not.toContain('Clarity');
    });

    test('students cannot create rubrics or apply them; cross-teacher edit stays closed', async () => {
      expect((await rubricApi.post('/api/rubrics', {
        assignment_id: 'asg1', name: 'R', criteria: [{ name: 'x' }]
      }, { token: tokens.student })).status).toBe(403);
      expect((await rubricApi.post('/api/rubrics/rub1/apply', {}, { token: tokens.student })).status).toBe(403);
      expect((await rubricApi.put('/api/rubrics/rub1', { name: 'Changed' }, { token: tokens.teacher2 })).status).toBe(403);
      expect(firebase.__read('rubrics', 'rub1').name).toBe('Essay rubric');
    });
  });

  describe('clubs: membership is always the caller\'s own', () => {
    beforeEach(() => {
      firebase.__seed('clubs', 'robotics', {
        name: 'Robotics', category: 'technical', is_active: true, member_count: 10
      });
    });

    test('a join/leave body naming someone else is ignored', async () => {
      const join = await clubsApi.post('/api/clubs/robotics/join', { user_id: 'STU2' }, { token: tokens.student });
      expect(join.status).toBe(200);
      const rows = firebase.__all('club_memberships');
      expect(rows.map((row) => row.user_id)).toEqual(['STU1']);

      firebase.__seed('club_memberships', 'STU2_robotics', { user_id: 'STU2', club_id: 'robotics', is_active: true });
      const leave = await clubsApi.post('/api/clubs/robotics/leave', { user_id: 'STU2' }, { token: tokens.student });
      expect(leave.status).toBe(200);
      expect(firebase.__read('club_memberships', 'STU2_robotics').is_active).toBe(true);
    });

    test('teachers and admins cannot join or leave student clubs', async () => {
      expect((await clubsApi.post('/api/clubs/robotics/join', {}, { token: tokens.teacher })).status).toBe(403);
      expect((await clubsApi.post('/api/clubs/robotics/join', {}, { token: tokens.admin })).status).toBe(403);
      expect(firebase.__all('club_memberships')).toHaveLength(0);
    });
  });

  describe('events', () => {
    const isoDay = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

    async function makeEvent() {
      const res = await eventsApi.post('/api/events', {
        title: 'Hack Night', event_date: isoDay(7), location: 'Lab 2'
      }, { token: tokens.teacher });
      expect(res.status).toBe(201);
      return res.body.data.id;
    }

    test('registering with a body naming someone else still registers only the caller', async () => {
      const id = await makeEvent();
      const res = await eventsApi.post(`/api/events/${id}/register`, { user_id: 'STU2' }, { token: tokens.student });
      expect(res.status).toBe(200);
      const rows = firebase.__all('event_registrations').filter((row) => row.event_id === id);
      expect(rows.map((row) => row.user_id)).toEqual(['STU1']);
    });

    test('anonymous listing hides organizer login ids; a signed-in organizer still sees their own', async () => {
      await makeEvent();

      const anon = await eventsApi.get('/api/events');
      expect(anon.status).toBe(200);
      expect(anon.body.data[0].created_by_name).toBe('Dr Teacher');
      expect(JSON.stringify(anon.body)).not.toContain('TCH1');

      const mine = await eventsApi.get('/api/events', { token: tokens.teacher });
      expect(mine.body.data[0].created_by).toBe('TCH1');
    });
  });

  describe('forum moderation', () => {
    async function askAndAnswer() {
      const q = await forumApi.post('/api/forum/questions', {
        title: 'How?', description: 'Explain', category: 'DSA'
      }, { token: tokens.student });
      expect(q.status).toBe(201);
      const a = await forumApi.post(`/api/forum/questions/${q.body.question.id}/answers`, {
        content: 'Like this'
      }, { token: tokens.student2 });
      expect(a.status).toBe(201);
      return { questionId: q.body.question.id, answerId: a.body.answer.id };
    }

    test('a teacher who is not the asker cannot accept; body-supplied authorship/accepted flags are ignored', async () => {
      const { questionId, answerId } = await askAndAnswer();
      expect((await forumApi.post(`/api/forum/answers/${answerId}/accept`, {}, { token: tokens.teacher })).status).toBe(403);
      expect(firebase.__read('forum_answers', answerId).is_accepted).toBe(false);

      const forged = await forumApi.post(`/api/forum/questions/${questionId}/answers`, {
        content: 'Forged', user_id: 'TCH1', is_accepted: true, upvotes: 99
      }, { token: tokens.student2 });
      expect(forged.status).toBe(201);
      const stored = firebase.__read('forum_answers', forged.body.answer.id);
      expect(stored.user_id).toBe('STU2');
      expect(stored.is_accepted).toBe(false);
      expect(stored.upvotes).toBe(0);
    });

    test('authorship comparisons are textual across id channels: numeric author cannot self-upvote (but can accept), and cannot double-vote', async () => {
      firebase.__seed('forum_questions', 'fq-num', {
        user_id: 4242, author_name: 'Numeric Author', title: 'Numeric?', description: 'd', category: 'c',
        status: 'open', views: 0, upvotes: 0, upvotedBy: [], answer_count: 1, created_at: '2025-01-01T00:00:00.000Z'
      });
      firebase.__seed('forum_answers', 'fa-num', {
        question_id: 'fq-num', user_id: 'STU1', author_name: 'Asha Student', content: 'ans',
        upvotes: 1, upvotedBy: [4242], is_accepted: false, created_at: '2025-01-01T00:00:00.000Z'
      });

      const selfVote = await forumApi.post('/api/forum/questions/fq-num/upvote', {}, { token: tokens.numericStudent });
      expect(selfVote.status).toBe(400);
      expect(firebase.__read('forum_questions', 'fq-num').upvotes).toBe(0);

      // The same person, voting from the other id channel, toggles OFF their
      // earlier numeric vote instead of adding a second one.
      const toggleOff = await forumApi.post('/api/forum/answers/fa-num/upvote', {}, { token: tokens.numericStudent });
      expect(toggleOff.status).toBe(200);
      expect(toggleOff.body).toMatchObject({ upvotes: 0, userHasUpvoted: false });

      const accept = await forumApi.post('/api/forum/answers/fa-num/accept', {}, { token: tokens.numericStudent });
      expect(accept.status).toBe(200);
      expect(firebase.__read('forum_answers', 'fa-num').is_accepted).toBe(true);
    });
  });

  describe('PYQ papers', () => {
    test('students cannot upload; a teacher upload cannot spoof the uploader or the download count', async () => {
      const asStudent = await pyqApi.post('/api/pyq/papers', {
        subject: 'Maths', year: 2024, semester: 1, examType: 'mid'
      }, { token: tokens.student });
      expect(asStudent.status).toBe(403);
      expect(firebase.__all('pyq_papers')).toHaveLength(0);

      const asTeacher = await pyqApi.post('/api/pyq/papers', {
        subject: 'Maths', year: 2024, semester: 1, examType: 'mid', uploaded_by: 'STU1', downloads: 999
      }, { token: tokens.teacher });
      expect(asTeacher.status).toBe(201);
      expect(asTeacher.body.paper.uploaded_by).toBe('TCH1');
      expect(asTeacher.body.paper.downloads).toBe(0);
    });

    test('paper detail exposes the uploader\'s name, not their login id', async () => {
      firebase.__seed('pyq_papers', 'p1', {
        subject: 'Maths', year: 2024, semester: 1, exam_type: 'mid', file_url: 'https://x/y.pdf',
        downloads: 3, uploaded_by: 'TCH1', uploaded_at: '2025-01-01T00:00:00.000Z'
      });

      const detail = await pyqApi.get('/api/pyq/papers/p1', { token: tokens.student });
      expect(detail.status).toBe(200);
      expect(detail.body.paper.uploaded_by).toBe('Dr Teacher');

      const list = await pyqApi.get('/api/pyq/papers', { token: tokens.student });
      expect(list.body.papers[0].uploaded_by).toBe('Dr Teacher');
    });

    test('a paper request always belongs to the caller, whatever the body claims', async () => {
      const res = await pyqApi.post('/api/pyq/requests', {
        subject: 'Physics', year: 2023, user_id: 'TCH1', status: 'approved'
      }, { token: tokens.student });
      expect(res.status).toBe(201);
      const stored = firebase.__all('pyq_requests')[0];
      expect(stored.user_id).toBe('STU1');
      expect(stored.status).toBe('pending');
    });
  });

  describe('calendar feed scope', () => {
    const future = '2030-05-01T10:00:00.000Z';

    function seedAssignments() {
      firebase.__seed('assignments', 'A-own', { title: 'OwnAssignment', created_by: 'TCH1', department: 'CSE', year: 3, deadline: future, is_active: true });
      firebase.__seed('assignments', 'A-cse-other', { title: 'OtherTeacherCSE', created_by: 'TCH2', department: 'CSE', year: 3, deadline: future, is_active: true });
      firebase.__seed('assignments', 'A-ece', { title: 'EceAssignment', created_by: 'TCH2', department: 'ECE', year: 2, deadline: future, is_active: true });
    }

    test('a teacher\'s feed (session and subscription token) contains only assignments they created', async () => {
      seedAssignments();

      const asSession = await calendarApi.get('/api/calendar.ics', { token: tokens.teacher, raw: true });
      expect(asSession.status).toBe(200);
      expect(asSession.text).toContain('OwnAssignment');
      expect(asSession.text).not.toContain('OtherTeacherCSE');
      expect(asSession.text).not.toContain('EceAssignment');

      const sub = await calendarApi.post('/api/calendar.ics/subscription', {}, { token: tokens.teacher });
      expect(sub.status).toBe(200);
      const path = new URL(sub.body.data.url).pathname + new URL(sub.body.data.url).search;
      const asToken = await calendarApi.get(path, { raw: true });
      expect(asToken.status).toBe(200);
      expect(asToken.text).toContain('OwnAssignment');
      expect(asToken.text).not.toContain('EceAssignment');
    });

    test('students stay department+year scoped; a student with no department/year on record gets no assignments', async () => {
      seedAssignments();
      firebase.__seed('assignments', 'A-null', { title: 'NullDeptAssignment', department: null, year: 3, deadline: future, is_active: true });

      const asStudent = await calendarApi.get('/api/calendar.ics', { token: tokens.student, raw: true });
      expect(asStudent.text).toContain('OwnAssignment');
      expect(asStudent.text).toContain('OtherTeacherCSE');
      expect(asStudent.text).not.toContain('EceAssignment');
      expect(asStudent.text).not.toContain('NullDeptAssignment');

      const noDept = await calendarApi.get('/api/calendar.ics', { token: tokens.noDeptStudent, raw: true });
      expect(noDept.status).toBe(200);
      expect(noDept.text).not.toContain('NullDeptAssignment');
      expect(noDept.text).not.toContain('OwnAssignment');
    });

    test('an admin feed still spans the institution', async () => {
      seedAssignments();
      const asAdmin = await calendarApi.get('/api/calendar.ics', { token: tokens.admin, raw: true });
      expect(asAdmin.status).toBe(200);
      expect(asAdmin.text).toContain('OwnAssignment');
      expect(asAdmin.text).toContain('EceAssignment');
    });
  });

  describe('bulk operations department scope', () => {
    const marksHeader = 'student_id,subject,exam_type,marks_obtained,total_marks,exam_date\n';
    const attHeader = 'student_id,subject,date,status,remarks\n';
    const today = new Date().toISOString().slice(0, 10);

    test('a CSE teacher\'s marks import cannot touch an ECE student, whatever the file says', async () => {
      const upload = bulkMultipart('marks.csv', `${marksHeader}ECE1,Maths,Quiz,8,10,${today}\nSTU1,Maths,Quiz,8,10,${today}\n`);
      const res = await bulkApi.upload('/api/bulk/marks/import', upload.body, upload.headers, { token: tokens.teacher });
      expect(res.status).toBe(403);
      expect(firebase.__all('marks')).toHaveLength(0);
    });

    test('a CSE teacher\'s attendance import cannot touch an ECE student', async () => {
      const upload = bulkMultipart('att.csv', `${attHeader}ECE1,Maths,${today},present,\n`);
      const res = await bulkApi.upload('/api/bulk/attendance/import', upload.body, upload.headers, { token: tokens.teacher });
      expect(res.status).toBe(403);
      expect(firebase.__all('attendance')).toHaveLength(0);
    });

    test('a teacher with no department on record cannot import at all; an admin can import any department', async () => {
      const noDeptUpload = bulkMultipart('marks.csv', `${marksHeader}STU1,Maths,Quiz,8,10,${today}\n`);
      const noDept = await bulkApi.upload('/api/bulk/marks/import', noDeptUpload.body, noDeptUpload.headers, { token: tokens.noDeptTeacher });
      expect(noDept.status).toBe(403);
      expect(firebase.__all('marks')).toHaveLength(0);

      const adminUpload = bulkMultipart('marks.csv', `${marksHeader}ECE1,Maths,Quiz,8,10,${today}\n`);
      const asAdmin = await bulkApi.upload('/api/bulk/marks/import', adminUpload.body, adminUpload.headers, { token: tokens.admin });
      expect(asAdmin.status).toBe(200);
      expect(firebase.__all('marks').map((row) => row.student_id)).toEqual(['ECE1']);
    });

    test('in-department imports still work for teachers', async () => {
      const upload = bulkMultipart('marks.csv', `${marksHeader}STU1,Maths,Quiz,8,10,${today}\n`);
      const res = await bulkApi.upload('/api/bulk/marks/import', upload.body, upload.headers, { token: tokens.teacher });
      expect(res.status).toBe(200);
      expect(res.body.data.success).toBe(1);
      expect(firebase.__all('marks')).toHaveLength(1);
    });

    test('the users template is admin-only like the users import/export; other templates stay teacher-accessible', async () => {
      const asTeacher = await bulkApi.get('/api/bulk/templates/users', { token: tokens.teacher, raw: true });
      expect(asTeacher.status).toBe(403);

      const asAdmin = await bulkApi.get('/api/bulk/templates/users', { token: tokens.admin, raw: true });
      expect(asAdmin.status).toBe(200);
      expect(asAdmin.text).toContain('username');

      const marksTemplate = await bulkApi.get('/api/bulk/templates/marks', { token: tokens.teacher, raw: true });
      expect(marksTemplate.status).toBe(200);
    });

    test('students cannot export anything', async () => {
      const res = await bulkApi.get('/api/bulk/export?type=marks&format=csv', { token: tokens.student, raw: true });
      expect(res.status).toBe(403);
    });
  });

  describe('hostel menu', () => {
    test('the menu is public by design (no personal data)', async () => {
      firebase.__seed('hostel_menu', 'm1', { date: '2030-01-01', meal_type: 'lunch', items: 'Rice' });
      const res = await hostelApi.get('/api/hostel/menu?date=2030-01-01');
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
    });
  });
});
