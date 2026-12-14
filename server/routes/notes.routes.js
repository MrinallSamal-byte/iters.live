const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/auth');
const multer = require('multer');
const path = require('path');
const fs = require('fs').promises;
const {
  createRecord,
  findOne,
  getRecord,
  listRecords,
  deleteRecord
} = require('../services/firebase-data.service');
const { isFirebaseAdminReady } = require('../database/firebase');
const { getUploadsBaseDir } = require('../utils/uploads-dir.util');
const { hasValidFileSignature, getMaxFileSize, cleanupUploadedFiles } = require('../config/multer');

// Extension whitelist keyed by validated MIME type — the stored extension is
// always derived from the accepted MIME, never from user input.
const NOTE_MIME_EXT = {
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'text/plain': '.txt'
};

function sanitizeNoteFilename(originalname = '') {
  const base = path.basename(String(originalname));
  const cleaned = base.toLowerCase().replace(/[^a-z0-9._-]/g, '_').replace(/\.{2,}/g, '.');
  return cleaned.replace(/^[._-]+/, '') || 'note';
}

const storage = multer.diskStorage({
  destination: async (req, file, cb) => {
    try {
      const uploadDir = path.join(getUploadsBaseDir(), 'notes');
      await fs.mkdir(uploadDir, { recursive: true });
      cb(null, uploadDir);
    } catch (error) {
      // An unhandled rejection here would leave the request hanging forever.
      cb(error);
    }
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const base = sanitizeNoteFilename(file.originalname).replace(/\.[a-z0-9]+$/, '');
    // Extension always comes from the validated MIME type, not user input
    cb(null, `${uniqueSuffix}-${base}${NOTE_MIME_EXT[file.mimetype] || '.bin'}`);
  }
});

const upload = multer({
  storage,
  // Same limit as /api/files/upload (MAX_FILE_SIZE env, 10MB default) so the
  // two upload surfaces cannot drift apart.
  limits: { fileSize: getMaxFileSize() },
  fileFilter: (req, file, cb) => {
    if (Object.prototype.hasOwnProperty.call(NOTE_MIME_EXT, file.mimetype)) {
      return cb(null, true);
    }
    // A rejected upload is the client's mistake: 400, not a masked 500.
    cb(Object.assign(new Error('Only PDF, DOC, DOCX, PPT, PPTX, and TXT files are allowed!'), { statusCode: 400 }));
  }
});

// Multer errors (oversize, rejected type) can leave a written file behind and
// would otherwise surface as a 500; clean up and report limit errors as 400.
const cleanupUploadError = async (err, req, res, next) => {
  await cleanupUploadedFiles(req).catch(() => {});
  if (err && typeof err.code === 'string' && err.code.startsWith('LIMIT_')) {
    err.statusCode = 400;
  }
  next(err);
};

// Download filename: the (teacher-supplied) title is reused as a filename, so
// strip CR/LF/control characters, quotes and path separators that could
// otherwise inject or corrupt Content-Disposition headers.
function noteDownloadFilename(note) {
  const rawExt = path.extname(note.file_path || '').toLowerCase();
  const ext = /^\.[a-z0-9]{1,10}$/.test(rawExt) ? rawExt : '.bin';
  const stem = String(note.title || 'note')
    .replace(/[\u0000-\u001f\u007f"\\/]/g, '_')
    .trim()
    .slice(0, 150);
  return `${stem || 'note'}${ext}`;
}

function toNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const IN_QUERY_CHUNK = 30;

/** Fetch users by id in Firestore-safe `in` chunks instead of listing the collection. */
async function lookupUsers(ids) {
  const found = new Map();
  const unique = Array.from(new Set(ids.filter(Boolean).map(String)));
  for (let index = 0; index < unique.length; index += IN_QUERY_CHUNK) {
    const users = await listRecords('users', {
      filters: [{ field: 'id', op: 'in', value: unique.slice(index, index + IN_QUERY_CHUNK) }]
    });
    users.forEach((user) => found.set(String(user.id), user));
  }
  return found;
}

/** Download counts for the given notes only, instead of listing all downloads. */
async function countDownloads(noteIds) {
  const counts = new Map();
  const unique = Array.from(new Set(noteIds.filter(Boolean).map(String)));
  for (let index = 0; index < unique.length; index += IN_QUERY_CHUNK) {
    const rows = await listRecords('note_downloads', {
      filters: [{ field: 'note_id', op: 'in', value: unique.slice(index, index + IN_QUERY_CHUNK) }]
    });
    rows.forEach((row) => counts.set(row.note_id, (counts.get(row.note_id) || 0) + 1));
  }
  return counts;
}

async function enrichNotes(notes, userId) {
  const [usersById, downloadCountById, favorites] = await Promise.all([
    lookupUsers(notes.map((note) => note.uploaded_by)),
    countDownloads(notes.map((note) => note.id)),
    listRecords('note_favorites', { filters: [{ field: 'user_id', value: userId }] })
  ]);

  const favoriteSet = new Set(favorites.map((item) => item.note_id));

  return notes.map((note) => {
    const uploader = usersById.get(String(note.uploaded_by));
    // Server-side storage details never leave the server: clients download
    // and preview through /notes/:id/download|view. file_path is still read
    // here (internally) to derive file_type.
    const { file_path: filePath, stored_name: _storedName, checksum: _checksum, ...publicNote } = note;
    return {
      ...publicNote,
      uploaded_by_name: uploader?.name || null,
      uploader_role: uploader?.role || null,
      downloads: downloadCountById.get(note.id) || 0,
      is_favorited: favoriteSet.has(note.id),
      file_type: path.extname(filePath || note.file_name || '').toUpperCase().replace('.', ''),
      file_size: note.file_size || 'Unknown'
    };
  });
}

router.get('/', authMiddleware, async (req, res) => {
  try {
    const { branch, semester, type, search, subject } = req.query;
    const userId = req.user.id;
    const userRole = req.user.role;

    // Push the exact == predicates below into Firestore; listRecords
    // re-applies every filter in memory, and the filters below stay as-is.
    const studentBranch = userRole === 'student' && !branch
      ? (req.user.department || req.user.branch)
      : null;
    const listFilters = [{ field: 'status', value: 'approved' }];
    if (branch) listFilters.push({ field: 'branch', value: branch });
    else if (studentBranch) listFilters.push({ field: 'branch', value: studentBranch });
    // `type` is compared with strict equality below, so it is an exact ==
    // predicate that can be pushed down alongside status/branch (the route's
    // in-memory re-filter stays as-is). semester is deliberately NOT pushed:
    // it is matched through toNumber() coercion on both sides, which an ==
    // (even numeric) pushdown would change for legacy string-stored values.
    if (type) listFilters.push({ field: 'type', value: type });

    let notes = await listRecords('notes', {
      filters: listFilters,
      orderBy: [{ field: 'created_at', direction: 'desc' }]
    });

    notes = notes.filter((note) => note.status === 'approved');
    if (branch) notes = notes.filter((note) => note.branch === branch);
    if (semester) notes = notes.filter((note) => toNumber(note.semester, null) === toNumber(semester, null));
    if (type) notes = notes.filter((note) => note.type === type);
    if (subject) notes = notes.filter((note) => String(note.subject || '').toLowerCase().includes(String(subject).toLowerCase()));
    if (search) {
      const q = String(search).toLowerCase();
      notes = notes.filter((note) =>
        String(note.title || '').toLowerCase().includes(q)
        || String(note.subject || '').toLowerCase().includes(q)
        || String(note.description || '').toLowerCase().includes(q)
      );
    }

    if (userRole === 'student' && !branch) {
      const userBranch = req.user.department || req.user.branch;
      if (userBranch) {
        notes = notes.filter((note) => note.branch === userBranch);
      }
    }

    const enriched = await enrichNotes(notes, userId);
    res.json({ success: true, notes: enriched });
  } catch (error) {
    console.error('Error fetching notes:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch notes' });
  }
});

router.get('/stats', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const [notes, downloads, favorites] = await Promise.all([
      listRecords('notes', { filters: [{ field: 'status', value: 'approved' }] }),
      listRecords('note_downloads', { filters: [{ field: 'user_id', value: userId }] }),
      listRecords('note_favorites', { filters: [{ field: 'user_id', value: userId }] })
    ]);

    const approvedNotes = notes.filter((note) => note.status === 'approved');
    res.json({
      success: true,
      totalNotes: approvedNotes.length,
      downloadedNotes: new Set(downloads.filter((item) => item.user_id === userId).map((item) => item.note_id)).size,
      savedNotes: favorites.filter((item) => item.user_id === userId).length,
      totalSubjects: new Set(approvedNotes.map((note) => note.subject).filter(Boolean)).size
    });
  } catch (error) {
    console.error('Error fetching stats:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch statistics' });
  }
});

// Registered before the parameterized GET /:id routes below so a specific
// path can never be consumed as a note id (Express matches in order).
router.get('/favorites/list', authMiddleware, async (req, res) => {
  try {
    const favorites = await listRecords('note_favorites', {
      filters: [{ field: 'user_id', value: req.user.id }],
      orderBy: [{ field: 'created_at', direction: 'desc' }]
    });
    const noteIds = new Set(favorites.map((item) => item.note_id));

    // Only the caller's favourited notes are read (chunked `id in` + the
    // approved-status predicate, both pushed to Firestore) instead of the
    // whole notes collection. The in-memory membership/status filter below
    // is kept verbatim, so non-string stored ids behave exactly as before.
    const uniqueFavoriteIds = Array.from(new Set(
      favorites.map((item) => item.note_id).filter((id) => id !== undefined && id !== null && id !== '')
    ));
    const notes = [];
    for (let index = 0; index < uniqueFavoriteIds.length; index += IN_QUERY_CHUNK) {
      notes.push(...await listRecords('notes', {
        filters: [
          { field: 'id', op: 'in', value: uniqueFavoriteIds.slice(index, index + IN_QUERY_CHUNK) },
          { field: 'status', value: 'approved' }
        ],
        orderBy: [{ field: 'created_at', direction: 'desc' }]
      }));
    }
    // Restore the single created_at-desc order the one whole-collection
    // query used to produce across chunks.
    notes.sort((left, right) => String(right.created_at || '').localeCompare(String(left.created_at || '')));

    const enriched = await enrichNotes(notes.filter((note) => noteIds.has(note.id) && note.status === 'approved'), req.user.id);
    res.json({ success: true, favorites: enriched });
  } catch (error) {
    console.error('Error fetching favorites:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch favorites' });
  }
});

router.get('/:id', authMiddleware, async (req, res) => {
  try {
    const note = await getRecord('notes', req.params.id);
    if (!note || note.status !== 'approved') {
      return res.status(404).json({ success: false, message: 'Note not found' });
    }

    const [enriched] = await enrichNotes([note], req.user.id);
    res.json({ success: true, note: enriched });
  } catch (error) {
    console.error('Error fetching note:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch note details' });
  }
});

router.get('/:id/download', authMiddleware, async (req, res) => {
  try {
    const note = await getRecord('notes', req.params.id);
    if (!note || note.status !== 'approved') {
      return res.status(404).json({ success: false, message: 'Note not found' });
    }

    const filePath = path.join(getUploadsBaseDir(), 'notes', path.basename(note.file_path));
    try {
      await fs.access(filePath);
    } catch (_) {
      return res.status(404).json({ success: false, message: 'File not found on server' });
    }

    await createRecord('note_downloads', {
      note_id: req.params.id,
      user_id: req.user.id,
      downloaded_at: new Date().toISOString()
    });

    // res.download bypasses the index.js send-time Cache-Control wrapper.
    // Same hardening as the inline view and /api/files/download: never let a
    // browser sniff uploaded bytes as HTML/script.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:");
    res.setHeader('Cache-Control', 'private, no-store');
    res.download(filePath, noteDownloadFilename(note));
  } catch (error) {
    console.error('Error downloading note:', error);
    res.status(500).json({ success: false, message: 'Failed to download note' });
  }
});

// Types a browser can render safely in a tab. Anything else is sent as a download.
const INLINE_PREVIEW_TYPES = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.txt': 'text/plain; charset=utf-8'
};

// Notes are not served statically (gated content), so previews stream through
// this authenticated route. The client opens the response via a blob URL.
router.get('/:id/view', authMiddleware, async (req, res) => {
  try {
    const note = await getRecord('notes', req.params.id);
    if (!note || note.status !== 'approved') {
      return res.status(404).json({ success: false, message: 'Note not found' });
    }

    const filePath = path.join(getUploadsBaseDir(), 'notes', path.basename(note.file_path));
    try {
      await fs.access(filePath);
    } catch (_) {
      return res.status(404).json({ success: false, message: 'File not found on server' });
    }

    const extension = path.extname(filePath).toLowerCase();
    const contentType = INLINE_PREVIEW_TYPES[extension];
    if (!contentType) {
      // res.download bypasses the index.js send-time Cache-Control wrapper.
      res.setHeader('Cache-Control', 'private, no-store');
      return res.download(filePath, noteDownloadFilename(note));
    }

    // Uploaded content is same-origin: never let it run script or be sniffed as HTML.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:");
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', 'inline');
    res.sendFile(filePath);
  } catch (error) {
    console.error('Error viewing note:', error);
    res.status(500).json({ success: false, message: 'Failed to view note' });
  }
});

router.post('/upload', authMiddleware, upload.single('file'), cleanupUploadError, async (req, res) => {
  try {
    const { title, subject, branch, semester, type, description } = req.body;

    if (!['teacher', 'admin'].includes(req.user.role)) {
      if (req.file) {
        await fs.unlink(req.file.path).catch(() => {});
      }
      return res.status(403).json({ success: false, message: 'Only teachers and admins can upload notes' });
    }

    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file uploaded' });
    }

    // Without a title/subject the note shows as "null.pdf" and cannot be found by
    // subject; branch is optional but, when given, must be plain text.
    // Control characters (incl. CR/LF) are rejected: the title is later reused
    // as a download filename, where they could corrupt response headers.
    const isText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max
      && !/[\u0000-\u001f\u007f]/.test(value);
    if (!isText(title, 200) || !isText(subject, 100) || (branch !== undefined && branch !== '' && !isText(branch, 60))) {
      await fs.unlink(req.file.path).catch(() => {});
      return res.status(400).json({ success: false, message: 'title (max 200) and subject (max 100) are required; branch must be at most 60 characters' });
    }

    if (!isFirebaseAdminReady) { await fs.unlink(req.file.path).catch(() => {}); return res.status(503).json({ success: false, message: 'Note uploads require database configuration' }); }

    // Magic-byte check (see config/multer): the declared MIME must match the
    // actual bytes, so HTML/script cannot be stored under a PDF/DOCX name.
    if (!(await hasValidFileSignature(req.file.path, req.file.mimetype))) {
      await fs.unlink(req.file.path).catch(() => {});
      return res.status(400).json({ success: false, message: 'File content does not match its declared type' });
    }

    const stats = await fs.stat(req.file.path);
    const fileSizeMB = `${(stats.size / (1024 * 1024)).toFixed(2)} MB`;
    const note = await createRecord('notes', {
      title: title.trim(),
      subject: subject.trim(),
      branch: branch ? String(branch).trim() : null,
      semester: toNumber(semester, null),
      type,
      description: description || '',
      file_path: req.file.filename,
      file_size: fileSizeMB,
      uploaded_by: req.user.id,
      status: 'approved'
    });

    res.json({
      success: true,
      message: 'Note uploaded successfully',
      noteId: note.id
    });
  } catch (error) {
    if (req.file) {
      await fs.unlink(req.file.path).catch(() => {});
    }
    console.error('Error uploading note:', error);
    res.status(500).json({ success: false, message: 'Failed to upload note' });
  }
});

router.post('/:id/favorite', authMiddleware, async (req, res) => {
  try {
    if (!isFirebaseAdminReady) return res.status(503).json({ success: false, message: 'Favorites require database configuration' });
    const existing = await findOne('note_favorites', {
      filters: [
        { field: 'note_id', value: req.params.id },
        { field: 'user_id', value: req.user.id }
      ]
    });

    if (existing) {
      await deleteRecord('note_favorites', existing.id);
      return res.json({ success: true, message: 'Removed from favorites', is_favorited: false });
    }

    // Favorites are taken only on published notes, like every other read,
    // download and view path in this router. (Un-favoriting above stays
    // allowed so a stale row on a since-unpublished note can be removed.)
    const note = await getRecord('notes', req.params.id);
    if (!note || note.status !== 'approved') {
      return res.status(404).json({ success: false, message: 'Note not found' });
    }

    await createRecord('note_favorites', {
      note_id: req.params.id,
      user_id: req.user.id
    });
    res.json({ success: true, message: 'Added to favorites', is_favorited: true });
  } catch (error) {
    console.error('Error toggling favorite:', error);
    res.status(500).json({ success: false, message: 'Failed to update favorite' });
  }
});

module.exports = router;
