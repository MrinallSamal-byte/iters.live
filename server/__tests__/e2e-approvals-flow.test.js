/** @jest-environment node */

// End-to-end approvals lifecycle across the files, admin and notes routers:
// teacher upload -> slim approvals queue -> pending stays hidden -> admin
// approves -> student note + downloads -> re-approve is a no-op -> second
// upload rejected with a reason -> hidden everywhere, visible in the
// uploader's mine-list -> re-reject is a no-op -> role gates hold.

const fs = require('fs');
const os = require('os');
const path = require('path');

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iter-e2e-approvals-'));
process.env.UPLOAD_DIR = uploadDir;

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const filesRouter = require('../routes/file.routes');
const adminRouter = require('../routes/admin.routes');
const notesRouter = require('../routes/notes.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

// Multipart helper from the file-notes test pattern. File content is a
// Buffer so the PDF carries a real %PDF- signature (uploads are
// signature-checked server-side).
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

describe('approvals flow (upload -> pending -> approve / reject)', () => {
  let api;
  let tokens;

  const REJECT_REASON = 'Blurry scan, please re-upload a clearer copy';

  beforeAll(() => {
    api = startHarness('/api/files', filesRouter, {
      extraRoutes: [
        { path: '/api/admin', router: adminRouter },
        { path: '/api/notes', router: notesRouter }
      ]
    });
    tokens = {
      student: tokenFor(USERS.student),
      teacher: tokenFor(USERS.teacher),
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
    Object.values(USERS).forEach((user) => firebase.__seed('users', user.id, user));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  // 'lecture' is a note category, so approval must publish a student note
  // and rejection must not.
  const uploadTeacherPdf = (fileName, marker) => {
    const { rawBody, headers } = multipart(
      { category: 'lecture', subject: 'Maths', description: 'Unit 1' },
      { name: fileName, type: 'application/pdf', content: Buffer.from(`%PDF-1.4 ${marker}`) }
    );
    return api.post('/api/files/upload', undefined, { token: tokens.teacher, rawBody, headers });
  };

  const auditsFor = (action, entityId) => firebase.__all('activity_log')
    .filter((entry) => entry.action === action && entry.entity_id === entityId);
  const notificationsFor = (title) => firebase.__all('notifications')
    .filter((item) => item.user_id === 'TCH1' && item.title === title);

  test('teacher upload stays hidden while pending, approval publishes once, rejection stays hidden, and both decisions are idempotent', async () => {
    // 1. Teacher uploads a real PDF; it waits for admin approval.
    const uploaded1 = await uploadTeacherPdf('unit1.pdf', 'approvals-flow-approved');
    expect(uploaded1.status).toBe(201);
    expect(uploaded1.body.data).toMatchObject({
      originalName: 'unit1.pdf', category: 'lecture', subject: 'Maths', approved: false
    });
    const file1Id = uploaded1.body.data.id;
    expect(file1Id).toBeTruthy();
    const stored1 = firebase.__read('files', file1Id);
    expect(stored1).toMatchObject({ approved: false, status: 'pending', uploaded_by: 'TCH1' });

    // 2. The admin approvals queue contains it, slim: display fields only,
    //    never the server path, stored name or checksum.
    const approvals1 = await api.get('/api/admin/approvals', { token: tokens.admin });
    expect(approvals1.status).toBe(200);
    const queued1 = approvals1.body.data.find((file) => file.id === file1Id);
    expect(queued1).toBeTruthy();
    expect(queued1).toMatchObject({
      original_name: 'unit1.pdf', category: 'lecture', subject: 'Maths',
      approved: false, status: 'pending', uploaded_by: 'TCH1', uploaded_by_name: 'Dr Teacher'
    });
    expect(queued1).not.toHaveProperty('file_path');
    expect(queued1).not.toHaveProperty('stored_name');
    expect(queued1).not.toHaveProperty('checksum');
    expect(JSON.stringify(queued1)).not.toContain(stored1.stored_name);
    expect(JSON.stringify(queued1)).not.toContain(stored1.checksum);
    expect(JSON.stringify(queued1)).not.toContain(stored1.file_path);

    // 3. While pending a student cannot download it, and it is in neither
    //    the notes list nor the student files list.
    expect((await api.get(`/api/files/download/${file1Id}`, { token: tokens.student })).status).toBe(403);
    expect((await api.get('/api/notes', { token: tokens.student })).body.notes).toHaveLength(0);
    const studentFilesPending = await api.get('/api/files', { token: tokens.student });
    expect(studentFilesPending.body.data.files.map((file) => file.id)).not.toContain(file1Id);

    // 4. Admin approves: the note is published and both downloads work.
    const approve1 = await api.post(`/api/files/approve/${file1Id}`, {}, { token: tokens.admin });
    expect(approve1.status).toBe(200);
    expect(approve1.body).toEqual({ success: true, message: 'File approved successfully' });

    const notesAfterApprove = (await api.get('/api/notes', { token: tokens.student })).body.notes;
    expect(notesAfterApprove).toHaveLength(1);
    const [note1] = notesAfterApprove;
    expect(note1).toMatchObject({
      title: 'unit1', subject: 'Maths', branch: 'CSE', status: 'approved', source_file_id: file1Id
    });
    expect(note1).not.toHaveProperty('file_path');
    expect(note1).not.toHaveProperty('stored_name');
    expect(note1).not.toHaveProperty('checksum');

    const noteDownload = await api.get(`/api/notes/${note1.id}/download`, { token: tokens.student, raw: true });
    expect(noteDownload.status).toBe(200);
    expect(noteDownload.text).toContain('%PDF-1.4 approvals-flow-approved');

    const fileDownload = await api.get(`/api/files/download/${file1Id}`, { token: tokens.student, raw: true });
    expect(fileDownload.status).toBe(200);
    expect(fileDownload.text).toContain('%PDF-1.4 approvals-flow-approved');

    // Approved files leave the approvals queue.
    const approvalsAfterApprove = await api.get('/api/admin/approvals', { token: tokens.admin });
    expect(approvalsAfterApprove.body.data.map((file) => file.id)).not.toContain(file1Id);

    // 5. Approving again is idempotent: same success shape, still exactly
    //    one published note, one approve audit, one notification, and the
    //    file record is not rewritten.
    const fileAfterFirstApprove = firebase.__read('files', file1Id);
    const approve2 = await api.post(`/api/files/approve/${file1Id}`, {}, { token: tokens.admin });
    expect(approve2.status).toBe(200);
    expect(approve2.body).toEqual({ success: true, message: 'File approved successfully' });
    expect(firebase.__all('notes').filter((note) => note.source_file_id === file1Id)).toHaveLength(1);
    expect(firebase.__all('notes')).toHaveLength(1);
    expect(auditsFor('file_approve', file1Id)).toHaveLength(1);
    expect(notificationsFor('File approved')).toHaveLength(1);
    expect(firebase.__read('files', file1Id)).toEqual(fileAfterFirstApprove);

    // 6. A second teacher upload is rejected with a reason.
    const uploaded2 = await uploadTeacherPdf('blurry-scan.pdf', 'approvals-flow-rejected');
    expect(uploaded2.status).toBe(201);
    expect(uploaded2.body.data).toMatchObject({ originalName: 'blurry-scan.pdf', approved: false });
    const file2Id = uploaded2.body.data.id;
    expect(file2Id).toBeTruthy();
    expect(file2Id).not.toBe(file1Id);

    const approvals2 = await api.get('/api/admin/approvals', { token: tokens.admin });
    const queued2 = approvals2.body.data.find((file) => file.id === file2Id);
    expect(queued2).toMatchObject({
      original_name: 'blurry-scan.pdf', approved: false, status: 'pending',
      uploaded_by: 'TCH1', uploaded_by_name: 'Dr Teacher'
    });
    expect(queued2).not.toHaveProperty('file_path');
    expect(queued2).not.toHaveProperty('stored_name');
    expect(queued2).not.toHaveProperty('checksum');

    const reject1 = await api.post(
      `/api/admin/approvals/${file2Id}/reject`, { reason: REJECT_REASON }, { token: tokens.admin }
    );
    expect(reject1.status).toBe(200);
    expect(reject1.body).toEqual({ success: true });

    const stored2 = firebase.__read('files', file2Id);
    expect(stored2).toMatchObject({
      approved: false, status: 'rejected', rejection_reason: REJECT_REASON, reviewed_by: 'ADM1'
    });
    expect(stored2.reviewed_at).toBeTruthy();

    // Students never see it: no note is published for it, it is absent from
    // the student files list, its download is refused, and it leaves the
    // approvals queue. The approved file's note is untouched.
    expect(firebase.__all('notes').filter((note) => note.source_file_id === file2Id)).toHaveLength(0);
    const notesAfterReject = (await api.get('/api/notes', { token: tokens.student })).body.notes;
    expect(notesAfterReject.map((note) => note.source_file_id)).toEqual([file1Id]);
    const studentFilesAfterReject = await api.get('/api/files', { token: tokens.student });
    expect(studentFilesAfterReject.body.data.files.map((file) => file.id)).toContain(file1Id);
    expect(studentFilesAfterReject.body.data.files.map((file) => file.id)).not.toContain(file2Id);
    expect((await api.get(`/api/files/download/${file2Id}`, { token: tokens.student })).status).toBe(403);
    const approvalsAfterReject = await api.get('/api/admin/approvals', { token: tokens.admin });
    expect(approvalsAfterReject.body.data.map((file) => file.id)).not.toContain(file2Id);

    // The uploader's mine-list shows the rejected status. toPublicFile does
    // not currently expose rejection_reason there: the reason is pinned on
    // the stored record (above) and in the rejection notification (below).
    // If the mine-list shape gains the field, its exact value is pinned.
    const mine = await api.get('/api/files?mine=true&limit=100', { token: tokens.teacher });
    expect(mine.status).toBe(200);
    const mineEntry = mine.body.data.files.find((file) => file.id === file2Id);
    expect(mineEntry).toMatchObject({
      original_name: 'blurry-scan.pdf', approved: false, status: 'rejected'
    });
    expect(mineEntry).not.toHaveProperty('file_path');
    expect(mineEntry).not.toHaveProperty('stored_name');
    expect(mineEntry).not.toHaveProperty('checksum');
    if (Object.prototype.hasOwnProperty.call(mineEntry, 'rejection_reason')) {
      expect(mineEntry.rejection_reason).toBe(REJECT_REASON);
    }
    const rejectNotifications = notificationsFor('File Rejected');
    expect(rejectNotifications).toHaveLength(1);
    expect(rejectNotifications[0].message).toContain(REJECT_REASON);

    // 7. Rejecting again (even with a different reason) is idempotent: the
    //    record, including the first reason, is unchanged and no audit or
    //    notification is duplicated.
    const fileAfterFirstReject = firebase.__read('files', file2Id);
    const reject2 = await api.post(
      `/api/admin/approvals/${file2Id}/reject`,
      { reason: 'A different reason that must be ignored' },
      { token: tokens.admin }
    );
    expect(reject2.status).toBe(200);
    expect(reject2.body).toEqual({ success: true });
    expect(firebase.__read('files', file2Id)).toEqual(fileAfterFirstReject);
    expect(firebase.__read('files', file2Id).rejection_reason).toBe(REJECT_REASON);
    expect(auditsFor('file_reject', file2Id)).toHaveLength(1);
    expect(notificationsFor('File Rejected')).toHaveLength(1);
    expect(firebase.__all('notes')).toHaveLength(1);

    // 8. Role gates: a teacher cannot approve (even to reverse a rejection),
    //    a student cannot approve or reject, and non-admins cannot list the
    //    approvals queue.
    expect((await api.post(`/api/files/approve/${file2Id}`, {}, { token: tokens.teacher })).status).toBe(403);
    expect(firebase.__read('files', file2Id)).toEqual(fileAfterFirstReject);
    expect((await api.post(`/api/files/approve/${file1Id}`, {}, { token: tokens.student })).status).toBe(403);
    expect((await api.post(
      `/api/admin/approvals/${file2Id}/reject`, { reason: 'x' }, { token: tokens.student }
    )).status).toBe(403);
    expect((await api.get('/api/admin/approvals', { token: tokens.student })).status).toBe(403);
    expect((await api.get('/api/admin/approvals', { token: tokens.teacher })).status).toBe(403);
  }, 30000);
});
