/** @jest-environment node */

// End-to-end assignment flow across the real files + assignments routers:
// teacher creates (dept/year scoped) -> scoped student list -> student uploads
// a real file via POST /api/files/upload -> submits with that file_id ->
// teacher submissions list -> teacher grades -> student my-submission.
// Plus the branches assignment.routes.test.js only covers with seeded files:
// cross-student file ownership through real uploads, late/legacy deadlines,
// text-only edits, and double-submit behaviour.

const fs = require('fs');
const os = require('os');
const path = require('path');

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iter-e2e-assignments-'));
process.env.UPLOAD_DIR = uploadDir;

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const assignmentsRouter = require('../routes/assignment.routes');
const filesRouter = require('../routes/file.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

const HOUR = 60 * 60 * 1000;
const ECE_STUDENT = {
  id: 'ECE1', registration_number: 'ECE1', name: 'Ece Student', email: 'ece1@iter.edu',
  role: 'student', department: 'ECE', year: 3, section: 'A', is_active: true
};
const YEAR2_STUDENT = {
  id: 'STUY2', registration_number: 'STUY2', name: 'Year2 Student', email: 'y2@iter.edu',
  role: 'student', department: 'CSE', year: 2, section: 'A', is_active: true
};

function multipart(fields, file) {
  const boundary = '----iterboundary';
  const chunks = Object.entries(fields).map(([name, value]) => Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`, 'utf8'
  ));
  chunks.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\n`
    + `Content-Type: ${file.type}\r\n\r\n`, 'utf8'
  ));
  chunks.push(Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content), 'utf8'));
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return {
    rawBody: Buffer.concat(chunks),
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
  };
}

describe('e2e assignments flow (files upload -> submit -> grade)', () => {
  let api;
  let tokens;

  beforeAll(() => {
    api = startHarness('/api/assignments', assignmentsRouter, {
      extraRoutes: [{ path: '/api/files', router: filesRouter }]
    });
    tokens = {
      teacher: tokenFor(USERS.teacher),
      teacher2: tokenFor(USERS.teacher2),
      student: tokenFor(USERS.student),
      student2: tokenFor(USERS.student2),
      eceStudent: tokenFor(ECE_STUDENT),
      year2Student: tokenFor(YEAR2_STUDENT),
      admin: tokenFor(USERS.admin)
    };
  });

  afterAll(async () => {
    await api.close();
    fs.rmSync(uploadDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    [...Object.values(USERS), ECE_STUDENT, YEAR2_STUDENT]
      .forEach((user) => firebase.__seed('users', user.id, user));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  const inHours = (hours) => new Date(Date.now() + hours * HOUR).toISOString();

  const createRes = (overrides = {}, token = tokens.teacher) => api.post('/api/assignments', {
    title: 'Lab report 1', description: 'Write it up', subject: 'Physics',
    department: 'CSE', year: '3', total_marks: 20, deadline: inHours(48), ...overrides
  }, { token });

  async function createId(overrides, token) {
    const res = await createRes(overrides, token);
    expect(res.status).toBe(201);
    return res.body.data.id;
  }

  async function uploadOk(token, file = {
    name: 'lab-answer.pdf', type: 'application/pdf', content: Buffer.from('%PDF-1.4 e2e assignment answer')
  }) {
    const { rawBody, headers } = multipart(
      { category: 'assignment', subject: 'Physics', description: 'E2E lab work' }, file
    );
    const res = await api.post('/api/files/upload', undefined, { token, rawBody, headers });
    expect(res.status).toBe(201);
    expect(res.body.data.id).toBeTruthy();
    return res.body.data.id;
  }

  const submit = (id, body, token = tokens.student) =>
    api.post(`/api/assignments/${id}/submit`, body, { token });

  const listIds = async (path, token) => {
    const res = await api.get(path, { token });
    expect(res.status).toBe(200);
    return res.body.data.map((item) => item.id);
  };

  test('full lifecycle: scoped create -> scoped list -> real upload -> submit with file_id -> teacher list -> grade -> student my-submission', async () => {
    // Teacher (CSE) creates for CSE year 3.
    const created = await createRes();
    expect(created.status).toBe(201);
    const id = created.body.data.id;
    // Only the CSE year-3 students are notified (STU1, STU2): not ECE, not year 2.
    expect(created.body.data.notified).toBe(2);
    expect(firebase.__read('assignments', id)).toMatchObject({
      department: 'CSE', year: 3, created_by: 'TCH1', allow_late: false, is_active: true
    });

    // Student lists: own class sees it; other department and other year do not.
    expect(await listIds('/api/assignments/student', tokens.student)).toContain(id);
    expect(await listIds('/api/assignments/student', tokens.eceStudent)).not.toContain(id);
    expect(await listIds('/api/assignments/student', tokens.year2Student)).not.toContain(id);
    const before = (await api.get('/api/assignments/student', { token: tokens.student })).body.data
      .find((item) => item.id === id);
    expect(before).toMatchObject({ submission_status: null, is_overdue: false });

    // A student of another department cannot submit to it either.
    expect((await submit(id, { submission_text: 'wrong class' }, tokens.eceStudent)).status).toBe(403);

    // Student uploads her own file for real; student uploads land pending approval.
    const fileId = await uploadOk(tokens.student);
    const storedFile = firebase.__read('files', fileId);
    expect(storedFile).toMatchObject({ uploaded_by: 'STU1', category: 'assignment', approved: false, status: 'pending' });
    expect(fs.existsSync(storedFile.file_path)).toBe(true);

    // Submit WITH the uploaded file_id (pending approval must not block it).
    const submitted = await submit(id, { submission_text: 'my lab answer', file_id: fileId });
    expect(submitted.status).toBe(200);
    expect(submitted.body.data.is_late).toBe(false);
    expect(firebase.__all('assignment_submissions')[0]).toMatchObject({
      assignment_id: id, student_id: 'STU1', file_id: fileId,
      submission_text: 'my lab answer', status: 'submitted', is_late: false
    });

    const afterSubmit = (await api.get('/api/assignments/student', { token: tokens.student })).body.data
      .find((item) => item.id === id);
    expect(afterSubmit.submission_status).toBe('submitted');

    // Teacher submissions list shows the file, text and student identity.
    const list = await api.get(`/api/assignments/${id}/submissions`, { token: tokens.teacher });
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({
      student_id: 'STU1', student_name: 'Asha Student', registration_number: 'STU1',
      submission_text: 'my lab answer', file_id: fileId, status: 'submitted',
      is_late: false, marks_obtained: null, feedback: null
    });

    // Teacher grades with marks + feedback.
    const graded = await api.post(`/api/assignments/${id}/grade`,
      { student_id: 'STU1', marks_obtained: 17, feedback: 'Good work' }, { token: tokens.teacher });
    expect(graded.status).toBe(200);

    // Student my-submission now shows the grade/feedback shape.
    const mine = await api.get(`/api/assignments/${id}/my-submission`, { token: tokens.student });
    expect(mine.status).toBe(200);
    expect(mine.body.data).toMatchObject({
      assignment_id: id, student_id: 'STU1', status: 'graded',
      marks_obtained: 17, feedback: 'Good work', graded_by: 'TCH1',
      file_id: fileId, submission_text: 'my lab answer'
    });
    expect(typeof mine.body.data.graded_at).toBe('string');

    // The other classmate has no submission here; the class list marks it graded.
    expect((await api.get(`/api/assignments/${id}/my-submission`, { token: tokens.student2 })).status).toBe(404);
    const gradedList = (await api.get('/api/assignments/my-assignments', { token: tokens.student })).body.data
      .find((item) => item.id === id);
    expect(gradedList.submission_status).toBe('graded');

    // And the teacher list reflects the grade too.
    const relist = await api.get(`/api/assignments/${id}/submissions`, { token: tokens.teacher });
    expect(relist.body.data[0]).toMatchObject({ status: 'graded', marks_obtained: 17, feedback: 'Good work' });
  });

  test('create scoping is actual: CSE teacher cannot publish to ECE, admin can; year scoping hides other years', async () => {
    const refused = await createRes({ department: 'ECE' });
    expect(refused.status).toBe(403);
    expect(refused.body.message).toMatch(/own department/);
    expect(firebase.__all('assignments')).toHaveLength(0);

    const eceId = await createId({ title: 'ECE worksheet', department: 'ECE' }, tokens.admin);
    expect(firebase.__read('assignments', eceId)).toMatchObject({ department: 'ECE', created_by: 'ADM1' });
    expect(await listIds('/api/assignments/student', tokens.eceStudent)).toContain(eceId);
    expect(await listIds('/api/assignments/student', tokens.student)).not.toContain(eceId);

    // Same department, other year: visible only to that year.
    const y2Id = await createId({ title: 'Year2 task', year: 2 });
    expect(await listIds('/api/assignments/student', tokens.year2Student)).toContain(y2Id);
    expect(await listIds('/api/assignments/student', tokens.student)).not.toContain(y2Id);
  });

  test('submitting another student\'s really-uploaded file_id is 403 on first submit and on edit, storing nothing extra', async () => {
    const id = await createId();
    const otherFileId = await uploadOk(tokens.student2, {
      name: 'ravi-answer.pdf', type: 'application/pdf', content: Buffer.from('%PDF-1.4 ravi answer')
    });
    expect(firebase.__read('files', otherFileId).uploaded_by).toBe('STU2');

    // First submit (create branch).
    const first = await submit(id, { submission_text: 'asha', file_id: otherFileId });
    expect(first.status).toBe(403);
    expect(first.body.message).toMatch(/only attach a file that you uploaded/);
    expect(firebase.__all('assignment_submissions')).toHaveLength(0);

    // Her own text-only submission succeeds...
    expect((await submit(id, { submission_text: 'asha v1' })).status).toBe(200);

    // ...but editing it to attach Ravi's file is refused and the original stands.
    const edit = await submit(id, { submission_text: 'asha v2', file_id: otherFileId });
    expect(edit.status).toBe(403);
    const rows = firebase.__all('assignment_submissions');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ submission_text: 'asha v1', file_id: null });

    // The rightful owner can attach his own upload.
    expect((await submit(id, { file_id: otherFileId }, tokens.student2)).status).toBe(200);
  });

  test('late submit: allow_late=false rejected, allow_late=true accepted, legacy row without the flag accepted', async () => {
    const past = inHours(-1);

    const strictId = await createId({ title: 'Strict deadline', allow_late: false });
    const lenientId = await createId({ title: 'Lenient deadline', allow_late: true });
    // Move both deadlines into the past through the owner edit endpoint.
    for (const target of [strictId, lenientId]) {
      expect((await api.put(`/api/assignments/${target}`, { deadline: past }, { token: tokens.teacher })).status).toBe(200);
    }

    const strict = await submit(strictId, { submission_text: 'too late' });
    expect(strict.status).toBe(403);
    expect(strict.body.code).toBe('DEADLINE_PASSED');
    expect(firebase.__all('assignment_submissions').filter((row) => row.assignment_id === strictId)).toHaveLength(0);

    const lenient = await submit(lenientId, { submission_text: 'late but allowed' });
    expect(lenient.status).toBe(200);
    expect(lenient.body.data.is_late).toBe(true);

    // Legacy row: created before allow_late existed (field absent), deadline past.
    const legacyId = await createId({ title: 'Legacy deadline' });
    const stored = firebase.__read('assignments', legacyId);
    delete stored.allow_late;
    firebase.__seed('assignments', legacyId, { ...stored, deadline: past });

    const legacy = await submit(legacyId, { submission_text: 'legacy late' });
    expect(legacy.status).toBe(200);
    expect(legacy.body.data.is_late).toBe(true);
    expect(firebase.__all('assignment_submissions')).toHaveLength(2);
  });

  test('editing submission text without re-sending file_id preserves the attached file', async () => {
    const id = await createId();
    const fileId = await uploadOk(tokens.student);

    expect((await submit(id, { submission_text: 'v1', file_id: fileId })).status).toBe(200);

    // Text-only edit: no file_id in the body.
    const edited = await submit(id, { submission_text: 'v2 edited' });
    expect(edited.status).toBe(200);

    const rows = firebase.__all('assignment_submissions');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ submission_text: 'v2 edited', file_id: fileId });

    const mine = await api.get(`/api/assignments/${id}/my-submission`, { token: tokens.student });
    expect(mine.body.data).toMatchObject({ submission_text: 'v2 edited', file_id: fileId });
  });

  test('double-submit updates the single submission (sequential and concurrent), never duplicating the row', async () => {
    const id = await createId();

    expect((await submit(id, { submission_text: 'first' })).status).toBe(200);
    const [firstRow] = firebase.__all('assignment_submissions');

    const second = await submit(id, { submission_text: 'second' });
    expect(second.status).toBe(200);
    let rows = firebase.__all('assignment_submissions');
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(firstRow.id);
    expect(rows[0].submission_text).toBe('second');

    // Two submits in flight at once for the classmate: both 200, still one row.
    const [a, b] = await Promise.all([
      submit(id, { submission_text: 'concurrent a' }, tokens.student2),
      submit(id, { submission_text: 'concurrent b' }, tokens.student2)
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    rows = firebase.__all('assignment_submissions').filter((row) => row.student_id === 'STU2');
    expect(rows).toHaveLength(1);
    expect(['concurrent a', 'concurrent b']).toContain(rows[0].submission_text);
  });
});
