/** @jest-environment node */

// Deep security pass for upload/download surfaces: magic-byte verification on
// files/notes/admit-cards, download authorization for pending files, download
// header/filename spoofing, size-limit consistency, and orphan cleanup.

const fs = require('fs');
const os = require('os');
const path = require('path');

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iter-sec-uploads-'));
process.env.UPLOAD_DIR = uploadDir;
process.env.MAX_FILE_SIZE = '10485760';

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const fileRouter = require('../routes/file.routes');
const notesRouter = require('../routes/notes.routes');
const admitCardRouter = require('../routes/admitcard.routes');
const profileRouter = require('../routes/profile.routes');
const { handleMulterError, getMaxFileSize } = require('../config/multer');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF');
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('png-filler-bytes')
]);
const HTML_BYTES = Buffer.from('<html><head><title>x</title></head><body><script>alert(1)</script></body></html>');
const ZIP_BYTES = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('zip-filler')]);

function multipart(fields, file) {
  const boundary = '----secUploadsBoundary';
  const parts = [];
  Object.entries(fields).forEach(([name, value]) => {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
    ));
  });
  if (file) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field || 'file'}"; filename="${file.name}"\r\n` +
      `Content-Type: ${file.type}\r\n\r\n`
    ));
    parts.push(Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content)));
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    rawBody: Buffer.concat(parts),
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

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader(name, value) { this.headers[name] = value; }
  };
}

describe('security deep pass: uploads and downloads', () => {
  let filesApi;
  let notesApi;
  let admitApi;
  let profApi;
  let tokens;

  beforeAll(() => {
    filesApi = startHarness('/api/files', fileRouter);
    notesApi = startHarness('/api/notes', notesRouter);
    admitApi = startHarness('/api/admitcard', admitCardRouter);
    profApi = startHarness('/api', profileRouter);
    tokens = {
      student: tokenFor(USERS.student),
      student2: tokenFor(USERS.student2),
      teacher: tokenFor(USERS.teacher),
      teacher2: tokenFor(USERS.teacher2),
      admin: tokenFor(USERS.admin)
    };
  });

  afterAll(async () => {
    await Promise.all([filesApi.close(), notesApi.close(), admitApi.close(), profApi.close()]);
    delete process.env.UPLOAD_DIR;
    delete process.env.MAX_FILE_SIZE;
    fs.rmSync(uploadDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    Object.values(USERS).forEach((user) => firebase.__seed('users', user.id, user));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  const uploadFile = (token, file, fields = { category: 'note' }) => {
    const { rawBody, headers } = multipart(fields, file);
    return filesApi.post('/api/files/upload', undefined, { token, rawBody, headers });
  };

  describe('size-limit configuration', () => {
    test('getMaxFileSize defaults to 10MB and strictly parses the env value', () => {
      const original = process.env.MAX_FILE_SIZE;
      try {
        delete process.env.MAX_FILE_SIZE;
        expect(getMaxFileSize()).toBe(10 * 1024 * 1024);
        process.env.MAX_FILE_SIZE = '10485760';
        expect(getMaxFileSize()).toBe(10485760);
        process.env.MAX_FILE_SIZE = '10485760bytes';
        expect(getMaxFileSize()).toBe(10 * 1024 * 1024);
        process.env.MAX_FILE_SIZE = '-5';
        expect(getMaxFileSize()).toBe(10 * 1024 * 1024);
        process.env.MAX_FILE_SIZE = '0';
        expect(getMaxFileSize()).toBe(10 * 1024 * 1024);
      } finally {
        process.env.MAX_FILE_SIZE = original;
      }
    });
  });

  describe('POST /api/files/upload magic-byte verification', () => {
    test('HTML bytes declared as application/pdf are rejected and leave no file or record', async () => {
      const before = listFilesRecursive(uploadDir);
      const res = await uploadFile(tokens.teacher, { name: 'evil.pdf', type: 'application/pdf', content: HTML_BYTES });

      expect(res.status).toBe(400);
      expect(firebase.__all('files')).toHaveLength(0);
      expect(listFilesRecursive(uploadDir)).toEqual(before);
    });

    test('PNG bytes declared as application/pdf (cross-type spoof) are rejected', async () => {
      const res = await uploadFile(tokens.teacher, { name: 'sneaky.pdf', type: 'application/pdf', content: PNG_BYTES });

      expect(res.status).toBe(400);
      expect(firebase.__all('files')).toHaveLength(0);
    });

    test('a real PDF still uploads', async () => {
      const res = await uploadFile(tokens.teacher, { name: 'unit1.pdf', type: 'application/pdf', content: PDF_BYTES });

      expect(res.status).toBe(201);
      expect(firebase.__all('files')).toHaveLength(1);
    });

    test('a real ZIP uploads and is stored, never extracted', async () => {
      const res = await uploadFile(tokens.student, { name: 'bundle.zip', type: 'application/zip', content: ZIP_BYTES });

      expect(res.status).toBe(201);
      const [stored] = firebase.__all('files');
      expect(path.extname(stored.stored_name)).toBe('.zip');
      expect(fs.existsSync(stored.file_path)).toBe(true);
    });

    test('double extensions cannot change the served type: evil.html.png with PNG bytes downloads as .png', async () => {
      const up = await uploadFile(tokens.student, { name: 'evil.html.png', type: 'image/png', content: PNG_BYTES });
      expect(up.status).toBe(201);
      const fileId = up.body.data.id;
      const [stored] = firebase.__all('files');
      expect(path.extname(stored.stored_name)).toBe('.png');

      const dl = await filesApi.get(`/api/files/download/${fileId}`, { token: tokens.student, raw: true });
      expect(dl.status).toBe(200);
      expect(dl.headers['content-disposition']).toContain('.png');
      expect(dl.headers['content-disposition']).not.toContain('.html');
      expect(dl.headers['content-type']).toContain('image/png');
    });

    test('a traversal filename is stored under a generated name inside the uploads dir', async () => {
      const res = await uploadFile(tokens.teacher, { name: '../../etc/evil.pdf', type: 'application/pdf', content: PDF_BYTES });

      expect(res.status).toBe(201);
      const [stored] = firebase.__all('files');
      expect(stored.stored_name).not.toContain('..');
      expect(path.dirname(stored.file_path)).toBe(uploadDir);
    });

    test('an oversized upload is a 400 and leaves no partial file behind', async () => {
      const big = Buffer.alloc(10 * 1024 * 1024 + 1024, 0x61);
      PDF_BYTES.copy(big, 0);
      const before = listFilesRecursive(uploadDir);
      const res = await uploadFile(tokens.teacher, { name: 'big.pdf', type: 'application/pdf', content: big });

      expect(res.status).toBe(400);
      expect(firebase.__all('files')).toHaveLength(0);
      expect(listFilesRecursive(uploadDir)).toEqual(before);
    });
  });

  describe('GET /api/files/download/:id authorization and headers', () => {
    const seedDownloadable = (id, overrides = {}) => {
      const storedPath = path.join(uploadDir, `${id}-stored.pdf`);
      fs.writeFileSync(storedPath, PDF_BYTES);
      firebase.__seed('files', id, {
        original_name: `${id}.pdf`,
        stored_name: `${id}-stored.pdf`,
        mime_type: 'application/pdf',
        file_path: storedPath,
        category: 'note',
        approved: true,
        status: 'approved',
        uploaded_by: 'STU1',
        download_count: 0,
        ...overrides
      });
      return storedPath;
    };

    test('pending file: owner and admin only — a non-owner teacher is denied', async () => {
      seedDownloadable('pend1', { approved: false, status: 'pending' });

      expect((await filesApi.get('/api/files/download/pend1', { token: tokens.student, raw: true })).status).toBe(200); // owner STU1
      expect((await filesApi.get('/api/files/download/pend1', { token: tokens.student2 })).status).toBe(403);
      expect((await filesApi.get('/api/files/download/pend1', { token: tokens.teacher2 })).status).toBe(403);
      expect((await filesApi.get('/api/files/download/pend1', { token: tokens.admin, raw: true })).status).toBe(200);
    });

    test('rejected file: owner and admin only', async () => {
      seedDownloadable('rej1', { approved: false, status: 'rejected' });

      expect((await filesApi.get('/api/files/download/rej1', { token: tokens.student2 })).status).toBe(403);
      expect((await filesApi.get('/api/files/download/rej1', { token: tokens.teacher })).status).toBe(403);
      expect((await filesApi.get('/api/files/download/rej1', { token: tokens.student, raw: true })).status).toBe(200); // owner
      expect((await filesApi.get('/api/files/download/rej1', { token: tokens.admin, raw: true })).status).toBe(200);
    });

    test('approved file: any signed-in user, served as pdf with nosniff even if the original name claims .html', async () => {
      seedDownloadable('appr1', { original_name: 'evil.html' });

      const res = await filesApi.get('/api/files/download/appr1', { token: tokens.student2, raw: true });
      expect(res.status).toBe(200);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-type']).toContain('application/pdf');
      expect(res.headers['content-disposition']).toContain('evil.pdf');
      expect(res.headers['content-disposition']).not.toContain('.html');
    });

    test('CRLF in a stored original name cannot inject response headers', async () => {
      seedDownloadable('crlf1', { original_name: 'evil\r\nX-Injected: pwned.pdf' });

      const res = await filesApi.get('/api/files/download/crlf1', { token: tokens.student, raw: true });
      expect(res.status).toBe(200);
      expect(res.headers['x-injected']).toBeUndefined();
      expect(res.headers['content-disposition']).not.toContain('\r\n');
    });
  });

  describe('POST /api/notes/upload', () => {
    const uploadNote = (token, file, fields = {}) => {
      const { rawBody, headers } = multipart(
        { title: 'Unit 1', subject: 'Maths', branch: 'CSE', ...fields },
        file
      );
      return notesApi.post('/api/notes/upload', undefined, { token, rawBody, headers });
    };

    test('a student is forbidden and the written file is cleaned up', async () => {
      const before = listFilesRecursive(uploadDir);
      const res = await uploadNote(tokens.student, { name: 'n.pdf', type: 'application/pdf', content: PDF_BYTES });

      expect(res.status).toBe(403);
      expect(firebase.__all('notes')).toHaveLength(0);
      expect(listFilesRecursive(uploadDir)).toEqual(before);
    });

    test('HTML bytes declared as application/pdf are rejected by magic-byte check', async () => {
      const before = listFilesRecursive(uploadDir);
      const res = await uploadNote(tokens.teacher, { name: 'n.pdf', type: 'application/pdf', content: HTML_BYTES });

      expect(res.status).toBe(400);
      expect(firebase.__all('notes')).toHaveLength(0);
      expect(listFilesRecursive(uploadDir)).toEqual(before);
    });

    test('PNG bytes declared as application/pdf are rejected', async () => {
      const res = await uploadNote(tokens.teacher, { name: 'n.pdf', type: 'application/pdf', content: PNG_BYTES });

      expect(res.status).toBe(400);
      expect(firebase.__all('notes')).toHaveLength(0);
    });

    test('a real PDF uploads as an approved note', async () => {
      const res = await uploadNote(tokens.teacher, { name: 'n.pdf', type: 'application/pdf', content: PDF_BYTES });

      expect(res.status).toBe(200);
      const [note] = firebase.__all('notes');
      expect(note).toMatchObject({ status: 'approved', uploaded_by: 'TCH1' });
      expect(note.file_path.endsWith('.pdf')).toBe(true);
    });

    test('a title containing CRLF/control characters is rejected (download filename injection)', async () => {
      const res = await uploadNote(
        tokens.teacher,
        { name: 'n.pdf', type: 'application/pdf', content: PDF_BYTES },
        { title: 'Bad\r\nInjected: x' }
      );

      expect(res.status).toBe(400);
      expect(firebase.__all('notes')).toHaveLength(0);
    });

    test('the notes size limit matches the shared 10MB configuration, not a hard-coded 20MB', async () => {
      const big = Buffer.alloc(11 * 1024 * 1024, 0x62);
      PDF_BYTES.copy(big, 0);
      const before = listFilesRecursive(uploadDir);
      const res = await uploadNote(tokens.teacher, { name: 'big.pdf', type: 'application/pdf', content: big });

      expect(res.status).toBe(400);
      expect(firebase.__all('notes')).toHaveLength(0);
      expect(listFilesRecursive(uploadDir)).toEqual(before);
    });

    test('a legacy note whose title contains CRLF still downloads without header injection', async () => {
      const notesDir = path.join(uploadDir, 'notes');
      fs.mkdirSync(notesDir, { recursive: true });
      fs.writeFileSync(path.join(notesDir, 'legacy.pdf'), PDF_BYTES);
      firebase.__seed('notes', 'legacy1', {
        title: 'Bad\r\nX-Injected: pwned',
        subject: 'Maths',
        branch: 'CSE',
        file_path: 'legacy.pdf',
        uploaded_by: 'TCH1',
        status: 'approved'
      });

      const res = await notesApi.get('/api/notes/legacy1/download', { token: tokens.student, raw: true });
      expect(res.status).toBe(200);
      expect(res.headers['x-injected']).toBeUndefined();
      expect(res.headers['content-disposition']).not.toContain('\r\n');
    });
  });

  describe('admit card upload and download', () => {
    const uploadAdmit = (token, file, fields) => {
      const { rawBody, headers } = multipart(fields, { field: 'admitCard', ...file });
      return admitApi.post('/api/admitcard/upload', undefined, { token, rawBody, headers });
    };

    test('a student cannot upload an admit card, even for themselves, and no file is left behind', async () => {
      const res = await uploadAdmit(
        tokens.student,
        { name: 'card.pdf', type: 'application/pdf', content: PDF_BYTES },
        { student_id: 'STU1' }
      );

      expect(res.status).toBe(403);
      expect(firebase.__all('admit_cards')).toHaveLength(0);
      const leftovers = listFilesRecursive(path.join(uploadDir, 'admitcards'));
      expect(leftovers).toHaveLength(0);
    });

    test('HTML bytes declared as application/pdf are rejected by magic-byte check', async () => {
      const res = await uploadAdmit(
        tokens.teacher,
        { name: 'card.pdf', type: 'application/pdf', content: HTML_BYTES },
        { student_id: 'STU1' }
      );

      expect(res.status).toBe(400);
      expect(firebase.__all('admit_cards')).toHaveLength(0);
      expect(listFilesRecursive(path.join(uploadDir, 'admitcards'))).toHaveLength(0);
    });

    test('a teacher uploading for a non-existent student is a 404 and stores nothing', async () => {
      const res = await uploadAdmit(
        tokens.teacher,
        { name: 'card.pdf', type: 'application/pdf', content: PDF_BYTES },
        { student_id: 'GHOST9' }
      );

      expect(res.status).toBe(404);
      expect(firebase.__all('admit_cards')).toHaveLength(0);
      expect(listFilesRecursive(path.join(uploadDir, 'admitcards'))).toHaveLength(0);
    });

    test('a teacher uploading a real PDF for an existing student succeeds', async () => {
      const res = await uploadAdmit(
        tokens.teacher,
        { name: 'card.pdf', type: 'application/pdf', content: PDF_BYTES },
        { student_id: 'STU1' }
      );

      expect(res.status).toBe(201);
      const [card] = firebase.__all('admit_cards');
      expect(card).toMatchObject({ student_id: 'STU1', uploaded_by: 'TCH1' });
    });

    test('registration_number resolves to the student user record', async () => {
      firebase.__seed('users', 'STU9', {
        id: 'STU9', registration_number: 'REG9', name: 'Reg Student', role: 'student', is_active: true
      });

      const res = await uploadAdmit(
        tokens.admin,
        { name: 'card.pdf', type: 'application/pdf', content: PDF_BYTES },
        { registration_number: 'REG9' }
      );

      expect(res.status).toBe(201);
      const [card] = firebase.__all('admit_cards');
      expect(card.student_id).toBe('STU9');
    });

    test('replacing an admit card deletes the previous file', async () => {
      const dir = path.join(uploadDir, 'admitcards');
      const countBefore = listFilesRecursive(dir).length;
      const first = await uploadAdmit(
        tokens.teacher,
        { name: 'card.pdf', type: 'application/pdf', content: PDF_BYTES },
        { student_id: 'STU1' }
      );
      expect(first.status).toBe(201);
      const [firstCard] = firebase.__all('admit_cards');
      const firstPath = firstCard.file_path;
      expect(fs.existsSync(firstPath)).toBe(true);

      const second = await uploadAdmit(
        tokens.teacher,
        { name: 'card2.pdf', type: 'application/pdf', content: PDF_BYTES },
        { student_id: 'STU1' }
      );
      expect(second.status).toBe(201);
      expect(fs.existsSync(firstPath)).toBe(false);
      // Net file count grows by the replacement file only, not by an orphan.
      expect(listFilesRecursive(dir)).toHaveLength(countBefore + 1);
    });

    test('download: only the student themselves, a teacher, or an admin; served with nosniff', async () => {
      const dir = path.join(uploadDir, 'admitcards');
      fs.mkdirSync(dir, { recursive: true });
      const stored = path.join(dir, 'STU1.pdf');
      fs.writeFileSync(stored, PDF_BYTES);
      firebase.__seed('admit_cards', 'admitcard-STU1', {
        student_id: 'STU1', file_path: stored, file_name: 'STU1.pdf', mime_type: 'application/pdf'
      });

      expect((await admitApi.get('/api/admitcard/STU1/download', { token: tokens.student2 })).status).toBe(403);

      const own = await admitApi.get('/api/admitcard/STU1/download', { token: tokens.student, raw: true });
      expect(own.status).toBe(200);
      expect(own.headers['x-content-type-options']).toBe('nosniff');

      expect((await admitApi.get('/api/admitcard/STU1/download', { token: tokens.teacher, raw: true })).status).toBe(200);
      expect((await admitApi.get('/api/admitcard/STU1/download', { token: tokens.admin, raw: true })).status).toBe(200);
    });
  });

  describe('profile photo orphan cleanup', () => {
    const avatarsDir = () => path.join(uploadDir, 'avatars');

    test('replacing an avatar deletes the previous avatar file', async () => {
      fs.mkdirSync(avatarsDir(), { recursive: true });
      const oldPath = path.join(avatarsDir(), 'old-avatar.png');
      fs.writeFileSync(oldPath, PNG_BYTES);
      firebase.__seed('users', 'STU1', {
        ...USERS.student, profile_picture: '/static/uploads/avatars/old-avatar.png'
      });

      const { rawBody, headers } = multipart({}, { field: 'avatar', name: 'new.png', type: 'image/png', content: PNG_BYTES });
      const res = await profApi.upload('/api/profile/photo', rawBody, headers, { token: tokens.student });

      expect(res.status).toBe(200);
      expect(fs.existsSync(oldPath)).toBe(false);
      expect(listFilesRecursive(avatarsDir())).toHaveLength(1);
    });

    test('deleting the photo also deletes the stored avatar file', async () => {
      fs.mkdirSync(avatarsDir(), { recursive: true });
      const oldPath = path.join(avatarsDir(), 'to-delete.png');
      fs.writeFileSync(oldPath, PNG_BYTES);
      firebase.__seed('users', 'STU1', {
        ...USERS.student, profile_picture: '/static/uploads/avatars/to-delete.png'
      });

      const res = await profApi.delete('/api/profile/photo', { token: tokens.student });
      expect(res.status).toBe(200);
      expect(fs.existsSync(oldPath)).toBe(false);
    });

    test('an oversized avatar is a 400 and leaves no partial file', async () => {
      const big = Buffer.alloc(2 * 1024 * 1024 + 4096, 0x63);
      PNG_BYTES.copy(big, 0);
      fs.mkdirSync(avatarsDir(), { recursive: true });
      const before = listFilesRecursive(avatarsDir());

      const { rawBody, headers } = multipart({}, { field: 'avatar', name: 'big.png', type: 'image/png', content: big });
      const res = await profApi.upload('/api/profile/photo', rawBody, headers, { token: tokens.student });

      expect(res.status).toBe(400);
      expect(listFilesRecursive(avatarsDir())).toEqual(before);
    });
  });

  describe('handleMulterError orphan cleanup', () => {
    test('a written file is removed when multer raises an error', async () => {
      const stray = path.join(uploadDir, 'stray.png');
      fs.writeFileSync(stray, PNG_BYTES);
      const res = mockRes();

      handleMulterError(new Error('boom /secret/path'), { file: { path: stray } }, res, jest.fn());

      // Cleanup may be async; poll until the file is gone AND the response was sent.
      for (let i = 0; i < 100 && (fs.existsSync(stray) || res.body === null); i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(res.statusCode).toBe(400);
      expect(fs.existsSync(stray)).toBe(false);
    });
  });
});
