/** @jest-environment node */

// End-to-end notes lifecycle beyond file-notes.test.js: a teacher upload
// goes through magic-byte rejection, pending invisibility, (idempotent)
// admin approval, student list filters, favorites, serving headers, and
// stats — each step pinned against the previous state, not just seeded rows.

const fs = require('fs');
const os = require('os');
const path = require('path');

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iter-e2e-notes-'));
process.env.UPLOAD_DIR = uploadDir;

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const filesRouter = require('../routes/file.routes');
const notesRouter = require('../routes/notes.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

// Copy of the multipart pattern from file-notes.test.js: real magic-byte
// signatures per MIME, because uploads are signature-checked server-side.
const PDF_BYTES = Buffer.from('%PDF-1.4 e2e-notes-payload\n%%EOF');
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('e2e-png-payload')
]);
const HTML_BYTES = Buffer.from('<!doctype html><html><head><title>x</title></head><body><script>alert(1)</script></body></html>');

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

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFilesRecursive(full) : [full];
  }).sort();
}

describe('end-to-end notes flow', () => {
  let api;
  let tokens;

  beforeAll(() => {
    api = startHarness('/api/files', filesRouter, { extraRoutes: [{ path: '/api/notes', router: notesRouter }] });
    tokens = {
      student: tokenFor(USERS.student),
      teacher: tokenFor(USERS.teacher),
      teacher2: tokenFor(USERS.teacher2),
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

  const pdfFile = () => ({ name: 'unit1.pdf', type: 'application/pdf', content: PDF_BYTES });

  const upload = (token, fields = {}, file = pdfFile()) => {
    const { rawBody, headers } = multipart({ category: 'lecture', subject: 'Maths', description: 'Unit 1', ...fields }, file);
    return api.post('/api/files/upload', undefined, { token, rawBody, headers });
  };

  // Teacher upload + admin approval; returns the published note's ids.
  const uploadAndApprove = async (fields = {}, file = pdfFile()) => {
    const uploaded = await upload(tokens.teacher, fields, file);
    expect(uploaded.status).toBe(201);
    const fileId = uploaded.body.data.id;

    const approved = await api.post(`/api/files/approve/${fileId}`, {}, { token: tokens.admin });
    expect(approved.status).toBe(200);

    const published = firebase.__all('notes').find((note) => note.source_file_id === fileId);
    expect(published).toBeTruthy();
    return { fileId, noteId: published.id, note: published };
  };

  const studentNotes = async (query = '') => {
    const res = await api.get(`/api/notes${query}`, { token: tokens.student });
    expect(res.status).toBe(200);
    return res.body.notes;
  };

  const idsOf = (notes) => notes.map((note) => note.id);

  const expectSubsetOf = (filteredIds, supersetIds) => {
    const superset = new Set(supersetIds);
    filteredIds.forEach((id) => expect(superset.has(id)).toBe(true));
  };

  const seedNote = (id, overrides = {}) => firebase.__seed('notes', id, {
    title: `Note ${id}`,
    subject: 'Maths',
    branch: 'CSE',
    semester: 3,
    type: 'lecture',
    description: '',
    file_path: `${id}.pdf`,
    file_size: '1.00 MB',
    uploaded_by: 'TCH1',
    status: 'approved',
    created_at: '2025-01-01T00:00:00.000Z',
    ...overrides
  });

  test('HTML bytes declared as application/pdf are rejected (400) and nothing is stored', async () => {
    const before = listFilesRecursive(uploadDir);

    const res = await upload(tokens.teacher, {}, { name: 'evil.pdf', type: 'application/pdf', content: HTML_BYTES });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, message: 'File content does not match its declared type' });
    expect(firebase.__all('files')).toHaveLength(0);
    expect(firebase.__all('notes')).toHaveLength(0);
    // The bytes multer wrote for the rejected upload must not be left behind.
    expect(listFilesRecursive(uploadDir)).toEqual(before);
  });

  test('a valid PNG upload stays pending: hidden from students, visible to its teacher (mine) and admin, and only owner/admin may download it', async () => {
    const uploaded = await upload(tokens.teacher, {}, { name: 'diagram.png', type: 'image/png', content: PNG_BYTES });
    expect(uploaded.status).toBe(201);
    expect(uploaded.body.data).toMatchObject({ approved: false });
    const fileId = uploaded.body.data.id;

    const [stored] = firebase.__all('files');
    expect(stored).toMatchObject({ mime_type: 'image/png', approved: false, status: 'pending', uploaded_by: 'TCH1' });
    expect(path.extname(stored.stored_name)).toBe('.png');

    // Invisible to students on both surfaces: the files list (approved-only)
    // and the notes list (no note is published from a pending file).
    const studentFiles = await api.get('/api/files', { token: tokens.student });
    expect(studentFiles.status).toBe(200);
    expect(idsOf(studentFiles.body.data.files)).not.toContain(fileId);
    expect(await studentNotes()).toEqual([]);
    expect(firebase.__all('notes')).toHaveLength(0);

    // Visible to the uploading teacher via mine=true, and only to them there.
    const mine = await api.get('/api/files?mine=true&limit=100', { token: tokens.teacher });
    expect(mine.status).toBe(200);
    expect(mine.body.data.files.find((file) => file.id === fileId))
      .toMatchObject({ approved: false, status: 'pending', mime_type: 'image/png' });
    const otherMine = await api.get('/api/files?mine=true&limit=100', { token: tokens.teacher2 });
    expect(idsOf(otherMine.body.data.files)).not.toContain(fileId);

    // Visible to admin in the pending queue.
    const adminPending = await api.get('/api/files?approved=false', { token: tokens.admin });
    expect(idsOf(adminPending.body.data.files)).toContain(fileId);

    // Another teacher may not download a pending file: owner/admin only.
    const denied = await api.get(`/api/files/download/${fileId}`, { token: tokens.teacher2 });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ success: false, message: 'Access denied - file not approved' });

    // The owner and an admin can download it.
    for (const token of [tokens.teacher, tokens.admin]) {
      const res = await api.get(`/api/files/download/${fileId}`, { token, raw: true });
      expect(res.status).toBe(200);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.text).toContain('e2e-png-payload');
    }
  });

  test('approving twice is idempotent and publishes exactly one student-visible note', async () => {
    const uploaded = await upload(tokens.teacher);
    expect(uploaded.status).toBe(201);
    const fileId = uploaded.body.data.id;
    expect(await studentNotes()).toEqual([]);

    const first = await api.post(`/api/files/approve/${fileId}`, {}, { token: tokens.admin });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ success: true });

    const second = await api.post(`/api/files/approve/${fileId}`, {}, { token: tokens.admin });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ success: true });

    expect(firebase.__all('files')).toHaveLength(1);
    expect(firebase.__all('notes')).toHaveLength(1);

    const notes = await studentNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ title: 'unit1', branch: 'CSE', status: 'approved', source_file_id: fileId });
  });

  test('branch/semester/type filters are exact subsets of the unfiltered student list', async () => {
    const { noteId: uploadedNoteId } = await uploadAndApprove();
    seedNote('filt-num3-lecture', { semester: 3, type: 'lecture' });
    // Legacy string-stored semester: matches ?semester=3 only because the
    // route coerces with toNumber() instead of pushing an == predicate.
    seedNote('filt-str3-lecture', { semester: '3', type: 'lecture' });
    seedNote('filt-num5-lecture', { semester: 5, type: 'lecture' });
    seedNote('filt-num3-tutorial', { semester: 3, type: 'tutorial' });

    const unfiltered = idsOf(await studentNotes());
    expect(unfiltered).toEqual(expect.arrayContaining([
      uploadedNoteId, 'filt-num3-lecture', 'filt-str3-lecture', 'filt-num5-lecture', 'filt-num3-tutorial'
    ]));

    // branch: the student's own branch keeps the uploaded note; another
    // branch excludes it (and every seeded note here is CSE).
    const byBranch = idsOf(await studentNotes('?branch=CSE'));
    expectSubsetOf(byBranch, unfiltered);
    expect(byBranch).toContain(uploadedNoteId);
    expect(await studentNotes('?branch=ECE')).toEqual([]);

    // semester (toNumber coercion on both sides)
    const bySemester = idsOf(await studentNotes('?semester=3'));
    expectSubsetOf(bySemester, unfiltered);
    expect(bySemester).toEqual(expect.arrayContaining(['filt-num3-lecture', 'filt-str3-lecture', 'filt-num3-tutorial']));
    expect(bySemester).not.toContain('filt-num5-lecture');

    // type
    const byLecture = idsOf(await studentNotes('?type=lecture'));
    expectSubsetOf(byLecture, unfiltered);
    expect(byLecture).toEqual(expect.arrayContaining(['filt-num3-lecture', 'filt-str3-lecture', 'filt-num5-lecture']));
    expect(byLecture).not.toContain('filt-num3-tutorial');
    expect(byLecture).not.toContain(uploadedNoteId);
    const byNotesType = idsOf(await studentNotes('?type=notes'));
    expectSubsetOf(byNotesType, unfiltered);
    expect(byNotesType).toContain(uploadedNoteId);
    expect(byNotesType).not.toContain('filt-num3-lecture');

    // All three together intersect to exactly the two semester-3 lectures.
    const combined = idsOf(await studentNotes('?branch=CSE&semester=3&type=lecture'));
    expectSubsetOf(combined, unfiltered);
    expect(new Set(combined)).toEqual(new Set(['filt-num3-lecture', 'filt-str3-lecture']));
  });

  test('a student favorites then unfavorites an approved upload, reflected in /favorites/list', async () => {
    const { noteId } = await uploadAndApprove();

    const added = await api.post(`/api/notes/${noteId}/favorite`, {}, { token: tokens.student });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({ success: true, is_favorited: true });

    const listed = await api.get('/api/notes/favorites/list', { token: tokens.student });
    expect(listed.status).toBe(200);
    expect(idsOf(listed.body.favorites)).toEqual([noteId]);
    expect(listed.body.favorites[0]).toMatchObject({ is_favorited: true, source_file_id: firebase.__all('notes')[0].source_file_id });

    const removed = await api.post(`/api/notes/${noteId}/favorite`, {}, { token: tokens.student });
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ success: true, is_favorited: false });

    const emptied = await api.get('/api/notes/favorites/list', { token: tokens.student });
    expect(emptied.status).toBe(200);
    expect(emptied.body.favorites).toEqual([]);
  });

  test('download serves the approved note with private/no-store + nosniff, and inline view carries the sandbox CSP', async () => {
    const { noteId } = await uploadAndApprove();

    const download = await api.get(`/api/notes/${noteId}/download`, { token: tokens.student, raw: true });
    expect(download.status).toBe(200);
    expect(download.text).toContain('e2e-notes-payload');
    expect(download.headers['cache-control']).toContain('private');
    expect(download.headers['cache-control']).toContain('no-store');
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    expect(download.headers['content-security-policy']).toContain('sandbox');

    const view = await api.get(`/api/notes/${noteId}/view`, { token: tokens.student, raw: true });
    expect(view.status).toBe(200);
    expect(view.text).toContain('e2e-notes-payload');
    expect(view.headers['content-security-policy']).toContain('sandbox');
    expect(view.headers['x-content-type-options']).toBe('nosniff');
    expect(view.headers['content-type']).toContain('application/pdf');
    expect(view.headers['content-disposition']).toContain('inline');
  });

  test('stats counts reflect the approved note once it is favorited and downloaded', async () => {
    const { noteId } = await uploadAndApprove();

    const before = await api.get('/api/notes/stats', { token: tokens.student });
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({
      success: true, totalNotes: 1, downloadedNotes: 0, savedNotes: 0, totalSubjects: 1
    });

    const favorited = await api.post(`/api/notes/${noteId}/favorite`, {}, { token: tokens.student });
    expect(favorited.status).toBe(200);
    const download = await api.get(`/api/notes/${noteId}/download`, { token: tokens.student, raw: true });
    expect(download.status).toBe(200);

    const after = await api.get('/api/notes/stats', { token: tokens.student });
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({
      success: true, totalNotes: 1, downloadedNotes: 1, savedNotes: 1, totalSubjects: 1
    });
  });
});
