/** @jest-environment node */

// Teacher uploads (files collection) must reach the student Notes page (notes collection).

const fs = require('fs');
const os = require('os');
const path = require('path');

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iter-file-notes-'));
process.env.UPLOAD_DIR = uploadDir;

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const filesRouter = require('../routes/file.routes');
const notesRouter = require('../routes/notes.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

function multipart(fields, file) {
  const boundary = '----iterboundary';
  const chunks = Object.entries(fields).map(([name, value]) => Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`, 'utf8'
  ));
  chunks.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\n`
    + `Content-Type: ${file.type}\r\n\r\n`, 'utf8'
  ));
  // File content may be a Buffer (real magic-byte signatures for binary
  // formats — uploads are signature-checked server-side since the security
  // deep pass) or a plain string for text fixtures.
  chunks.push(Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content), 'utf8'));
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return {
    rawBody: Buffer.concat(chunks),
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
  };
}

describe('uploads and student notes', () => {
  let api;
  let tokens;

  beforeAll(() => {
    api = startHarness('/api/files', filesRouter, { extraRoutes: [{ path: '/api/notes', router: notesRouter }] });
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

  const upload = (token, fields = {}, file = { name: 'unit1.pdf', type: 'application/pdf', content: '%PDF-1.4 test' }) => {
    const { rawBody, headers } = multipart({ category: 'lecture', subject: 'Maths', description: 'Unit 1', ...fields }, file);
    return api.post('/api/files/upload', undefined, { token, rawBody, headers });
  };

  test('an approved teacher upload appears in the student\'s notes, and can be fetched', async () => {
    const uploaded = await upload(tokens.teacher);
    expect(uploaded.status).toBe(201);
    const fileId = uploaded.body.data.id;

    // Not visible while it waits for approval.
    expect((await api.get('/api/notes', { token: tokens.student })).body.notes).toHaveLength(0);

    expect((await api.post(`/api/files/approve/${fileId}`, {}, { token: tokens.admin })).status).toBe(200);

    const notes = (await api.get('/api/notes', { token: tokens.student })).body.notes;
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ title: 'unit1', subject: 'Maths', branch: 'CSE', status: 'approved', source_file_id: fileId });
    expect(notes[0]).not.toHaveProperty('file_path');
    expect(notes[0]).not.toHaveProperty('stored_name');
    expect(notes[0]).not.toHaveProperty('checksum');

    const download = await api.get(`/api/notes/${notes[0].id}/download`, { token: tokens.student, raw: true });
    expect(download.status).toBe(200);
    expect(download.text).toContain('%PDF-1.4 test');
  });

  test('approving the same file twice publishes one note', async () => {
    const fileId = (await upload(tokens.teacher)).body.data.id;
    await api.post(`/api/files/approve/${fileId}`, {}, { token: tokens.admin });
    await api.post(`/api/files/approve/${fileId}`, {}, { token: tokens.admin });

    expect(firebase.__all('notes')).toHaveLength(1);
  });

  test('an admin upload is published at once', async () => {
    await upload(tokens.admin);

    expect(firebase.__all('notes')).toHaveLength(1);
  });

  // Every MIME the upload filter allows must map to its real extension.
  // ppt/pptx/txt/zip used to fall through to ".bin" in getExtensionFromMime.
  // Real magic-byte signatures per format (server signature-checks uploads).
  const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const PK = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  test.each([
    ['application/pdf', 'notes.pdf', '.pdf', Buffer.from('%PDF-1.4 tiny')],
    ['application/msword', 'notes.doc', '.doc', Buffer.concat([OLE, Buffer.from('tiny')])],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'notes.docx', '.docx', Buffer.concat([PK, Buffer.from('tiny')])],
    ['application/vnd.ms-powerpoint', 'slides.ppt', '.ppt', Buffer.concat([OLE, Buffer.from('tiny')])],
    ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'slides.pptx', '.pptx', Buffer.concat([PK, Buffer.from('tiny')])],
    ['image/jpeg', 'photo.jpg', '.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
    ['image/jpg', 'photo.jpg', '.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
    ['image/png', 'photo.png', '.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ['text/plain', 'readme.txt', '.txt', Buffer.from('tiny-content')],
    ['application/zip', 'archive.zip', '.zip', Buffer.concat([PK, Buffer.from('tiny')])]
  ])('uploading %s stores the file as %s, not .bin', async (mime, name, ext, content) => {
    const res = await upload(tokens.teacher, {}, { name, type: mime, content });

    expect(res.status).toBe(201);
    const stored = firebase.__all('files');
    expect(stored).toHaveLength(1);
    expect(stored[0].mime_type).toBe(mime);
    expect(path.extname(stored[0].stored_name)).toBe(ext);
    expect(fs.existsSync(stored[0].file_path)).toBe(true);
  });

  test('material that is not a study note (an assignment file) does not become a note', async () => {
    const fileId = (await upload(tokens.teacher, { category: 'assignment' })).body.data.id;
    await api.post(`/api/files/approve/${fileId}`, {}, { token: tokens.admin });

    expect(firebase.__all('notes')).toHaveLength(0);
  });

  test.each([
    ['a quote and an event handler', 'x" onmouseover="alert(1)'],
    ['markup', '<img src=x onerror=alert(1)>'],
    ['too long', 'a'.repeat(60)]
  ])('a category containing %s is rejected', async (_label, category) => {
    const res = await upload(tokens.student, { category });

    expect(res.status).toBe(400);
    expect(firebase.__all('files')).toHaveLength(0);
  });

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

  test('GET /favorites/list returns the caller\'s approved favorite notes (not a note lookup)', async () => {
    seedNote('fav-note');
    seedNote('plain-note');
    seedNote('pending-note', { status: 'pending', created_at: '2025-01-03T00:00:00.000Z' });
    firebase.__seed('note_favorites', 'fav1', { note_id: 'fav-note', user_id: 'STU1', created_at: '2025-01-02T00:00:00.000Z' });
    firebase.__seed('note_favorites', 'fav2', { note_id: 'pending-note', user_id: 'STU1', created_at: '2025-01-02T00:00:00.000Z' });
    firebase.__seed('note_favorites', 'fav3', { note_id: 'plain-note', user_id: 'STU2', created_at: '2025-01-02T00:00:00.000Z' });

    const res = await api.get('/api/notes/favorites/list', { token: tokens.student });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });
    expect(Array.isArray(res.body.favorites)).toBe(true);
    expect(res.body.favorites.map((note) => note.id)).toEqual(['fav-note']);
    expect(res.body.favorites[0]).toMatchObject({ title: 'Note fav-note', is_favorited: true });
    // A shadowed request would be treated as GET /:id with id="favorites"
    // (404 { note: ... } shape), so the list shape above is the regression check.
    expect(res.body.note).toBeUndefined();
  });

  test('GET /:id still returns a real note by id', async () => {
    seedNote('real-note');

    const res = await api.get('/api/notes/real-note', { token: tokens.student });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.note).toMatchObject({ id: 'real-note', title: 'Note real-note' });
  });

  test('list, detail and favorites strip server storage fields but keep the display shape', async () => {
    seedNote('fat-note', { stored_name: 'stored-fat-note.pdf', checksum: 'deadbeef' });
    firebase.__seed('note_favorites', 'fav-fat', { note_id: 'fat-note', user_id: 'STU1', created_at: '2025-01-02T00:00:00.000Z' });

    const listed = (await api.get('/api/notes', { token: tokens.student })).body.notes.find((note) => note.id === 'fat-note');
    const detail = (await api.get('/api/notes/fat-note', { token: tokens.student })).body.note;
    const favorite = (await api.get('/api/notes/favorites/list', { token: tokens.student })).body.favorites.find((note) => note.id === 'fat-note');

    for (const note of [listed, detail, favorite]) {
      expect(note).not.toHaveProperty('file_path');
      expect(note).not.toHaveProperty('stored_name');
      expect(note).not.toHaveProperty('checksum');
      expect(JSON.stringify(note)).not.toContain('stored-fat-note');
      // file_type is still derived server-side from the (unstripped) file_path.
      expect(note).toMatchObject({
        id: 'fat-note', title: 'Note fat-note', subject: 'Maths', branch: 'CSE', semester: 3,
        type: 'lecture', status: 'approved', file_size: '1.00 MB', file_type: 'PDF',
        uploaded_by: 'TCH1', uploaded_by_name: 'Dr Teacher', uploader_role: 'teacher', downloads: 0,
        is_favorited: true, created_at: '2025-01-01T00:00:00.000Z'
      });
    }
  });

  test('POST /:id/favorite toggles the favorite listed by /favorites/list', async () => {
    seedNote('toggle-note');

    const added = await api.post('/api/notes/toggle-note/favorite', {}, { token: tokens.student });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({ success: true, is_favorited: true });

    const listed = await api.get('/api/notes/favorites/list', { token: tokens.student });
    expect(listed.body.favorites.map((note) => note.id)).toEqual(['toggle-note']);

    const removed = await api.post('/api/notes/toggle-note/favorite', {}, { token: tokens.student });
    expect(removed.body).toMatchObject({ success: true, is_favorited: false });

    const emptied = await api.get('/api/notes/favorites/list', { token: tokens.student });
    expect(emptied.body.favorites).toEqual([]);
  });

  test('GET /stats is not shadowed by GET /:id', async () => {
    seedNote('stats-note');
    firebase.__seed('note_favorites', 'fav-stats', { note_id: 'stats-note', user_id: 'STU1', created_at: '2025-01-02T00:00:00.000Z' });

    const res = await api.get('/api/notes/stats', { token: tokens.student });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, totalNotes: 1, savedNotes: 1 });
  });

  test('"mine=true" lists only the caller\'s own uploads, even beyond other people\'s newer files', async () => {
    firebase.__seed('files', 'mine1', { original_name: 'mine.pdf', uploaded_by: 'TCH1', approved: false, created_at: '2025-01-01T00:00:00.000Z' });
    for (let i = 0; i < 60; i += 1) {
      firebase.__seed('files', `other${i}`, { original_name: `o${i}.pdf`, uploaded_by: 'ADM1', approved: true, created_at: `2025-02-${String((i % 27) + 1).padStart(2, '0')}T00:00:00.000Z` });
    }

    const res = await api.get('/api/files?mine=true&limit=100', { token: tokens.teacher });

    expect(res.status).toBe(200);
    expect(res.body.data.files.map((file) => file.id)).toEqual(['mine1']);
  });
});
