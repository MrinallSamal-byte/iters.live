/**
 * Study material reaches students through the `notes` collection, but teachers
 * upload it through the generic file endpoint (`files`, admin-approved). Without
 * a bridge an approved upload sat in `files` forever and the student Notes page
 * - which only reads `notes` - never showed it, despite the "now visible to
 * students" notification.
 */
const fs = require('fs').promises;
const path = require('path');
const { createRecord, getRecord, listRecords } = require('./firebase-data.service');
const { getUploadsBaseDir } = require('../utils/uploads-dir.util');

// Categories the teacher upload form offers for study material, plus the
// legacy 'note' labels.
const NOTE_CATEGORIES = new Set(['note', 'notes', 'lecture', 'tutorial', 'lab', 'reference', 'presentation', 'book']);

// Same document types the notes endpoint accepts and can serve.
const NOTE_MIME_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain'
]);

function isNoteMaterial(file) {
  return Boolean(file)
    && NOTE_CATEGORIES.has(String(file.category || '').toLowerCase())
    && NOTE_MIME_TYPES.has(file.mime_type);
}

function formatSize(bytes) {
  const size = Number(bytes);
  return Number.isFinite(size) ? `${(size / (1024 * 1024)).toFixed(2)} MB` : 'Unknown';
}

/**
 * Publish an approved study-material file as a note (idempotent).
 * Returns the note, or null when the file is not note material or could not be
 * published. Never throws: approval has already been committed.
 */
async function publishFileAsNote(file) {
  if (!isNoteMaterial(file) || !file.stored_name || !file.file_path) return null;

  try {
    const existing = await listRecords('notes', { filters: [{ field: 'source_file_id', value: String(file.id) }], limit: 1 });
    if (existing.length > 0) return existing[0];

    const notesDir = path.join(getUploadsBaseDir(), 'notes');
    await fs.mkdir(notesDir, { recursive: true });
    const storedName = path.basename(file.stored_name);
    await fs.copyFile(file.file_path, path.join(notesDir, storedName));

    const uploader = file.uploaded_by ? await getRecord('users', String(file.uploaded_by)) : null;
    const title = String(file.original_name || storedName).replace(/\.[A-Za-z0-9]+$/, '') || 'Untitled';

    return await createRecord('notes', {
      title,
      subject: file.subject || 'General',
      // Students are shown the notes of their own department.
      branch: (uploader && uploader.department) || null,
      semester: null,
      type: 'notes',
      description: file.description || '',
      file_path: storedName,
      file_size: formatSize(file.file_size),
      uploaded_by: file.uploaded_by,
      status: 'approved',
      source_file_id: String(file.id)
    });
  } catch (error) {
    console.error(`Could not publish file ${file.id} as a note:`, error.message);
    return null;
  }
}

module.exports = { publishFileAsNote, isNoteMaterial, NOTE_CATEGORIES };
