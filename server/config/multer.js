/**
 * Multer Configuration for File Uploads
 * Handles avatar and document uploads with validation
 */

const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { generateUniqueFilename, sanitizeFilename, ensureDir, getExtensionFromMime } = require('../utils/file.util');
const { getUploadsBaseDir } = require('../utils/uploads-dir.util');

// Storage configuration
const storage = multer.diskStorage({
    destination: async (req, file, cb) => {
        let uploadSubdir = 'misc';

        // Determine upload path based on field name
        if (file.fieldname === 'avatar' || file.fieldname === 'photo') {
            uploadSubdir = 'avatars';
        } else if (file.fieldname === 'admitCard') {
            uploadSubdir = 'admitcards';
        } else if (file.fieldname === 'assignment') {
            uploadSubdir = 'assignments';
        } else if (file.fieldname === 'notes') {
            uploadSubdir = 'notes';
        }
        const uploadPath = path.join(getUploadsBaseDir(), uploadSubdir);
        try {
            // Ensure directory exists (sync fallback for multer callback)
            await ensureDir(uploadPath);
        } catch (e) {
            try {
                fs.mkdirSync(uploadPath, { recursive: true });
            } catch (err) {
                return cb(err);
            }
        }
        cb(null, uploadPath);
    },
    filename: (req, file, cb) => {
        // Stored-XSS fix: derive extension from the validated MIME type instead of
        // trusting the client-supplied filename (blocks .html/.svg double extensions)
        const ext = getExtensionFromMime(file.mimetype) || '.bin';
        const uniqueName = generateUniqueFilename(`${Date.now()}${ext}`);
        cb(null, uniqueName);
    }
});

const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

// MAX_FILE_SIZE is in bytes (see .env.example/render.yaml). Only a plain
// positive integer is honoured: "10MB" or "10485760bytes" must not silently
// become a 10-byte limit via parseInt.
function getMaxFileSize(defaultSize = DEFAULT_MAX_FILE_SIZE) {
    const raw = process.env.MAX_FILE_SIZE;
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
        const parsed = Number(raw.trim());
        if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
    return defaultSize;
}

// Magic-byte verification: multer's fileFilter only sees the client-declared
// MIME type, so an HTML/script payload declared as application/pdf would be
// stored under a trusted extension. Verify the leading bytes actually match
// the declared type (the stored extension is derived from that same type).
async function hasValidFileSignature(filePath, mimeType) {
    const ext = getExtensionFromMime(mimeType);
    if (!ext) return false;
    let handle;
    try {
        handle = await fs.promises.open(filePath, 'r');
        const head = Buffer.alloc(8192);
        const { bytesRead } = await handle.read(head, 0, head.length, 0);
        if (bytesRead < 4) return false;
        switch (ext) {
            case '.jpg':
            case '.jpeg':
                return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
            case '.png':
                return bytesRead >= 8
                    && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
                    && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a;
            case '.gif': {
                const sig = head.subarray(0, 6).toString('ascii');
                return sig === 'GIF87a' || sig === 'GIF89a';
            }
            case '.webp':
                return bytesRead >= 12
                    && head.subarray(0, 4).toString('ascii') === 'RIFF'
                    && head.subarray(8, 12).toString('ascii') === 'WEBP';
            case '.pdf':
                // PDF readers tolerate junk before the header; accept %PDF- within the first 1024 bytes.
                return head.subarray(0, Math.min(bytesRead, 1024)).includes('%PDF-');
            case '.doc':
            case '.xls':
            case '.ppt':
                // OLE compound file signature.
                return head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0
                    && head[4] === 0xa1 && head[5] === 0xb1 && head[6] === 0x1a && head[7] === 0xe1;
            case '.docx':
            case '.xlsx':
            case '.pptx':
            case '.zip':
                // ZIP local-file, empty-archive, or spanned signatures (OOXML are ZIP containers).
                return head[0] === 0x50 && head[1] === 0x4b
                    && ((head[2] === 0x03 && head[3] === 0x04)
                        || (head[2] === 0x05 && head[3] === 0x06)
                        || (head[2] === 0x07 && head[3] === 0x08));
            case '.txt':
                // Plain text has no signature; reject NUL bytes (binary payload) in the head.
                return bytesRead > 0 && !head.subarray(0, bytesRead).includes(0);
            default:
                return false;
        }
    } catch (_) {
        return false;
    } finally {
        if (handle) await handle.close().catch(() => {});
    }
}

function uploadedFilePaths(req) {
    const paths = [];
    if (req && req.file && req.file.path) paths.push(req.file.path);
    if (req && req.files) {
        if (Array.isArray(req.files)) {
            req.files.forEach((file) => { if (file && file.path) paths.push(file.path); });
        } else {
            Object.values(req.files).forEach((files) => {
                (Array.isArray(files) ? files : [files]).forEach((file) => {
                    if (file && file.path) paths.push(file.path);
                });
            });
        }
    }
    return paths;
}

// Remove any file multer already wrote to disk (used on error paths so a
// rejected/failed upload never leaves an orphaned temp file behind).
async function cleanupUploadedFiles(req) {
    await Promise.all(uploadedFilePaths(req).map((filePath) => fs.promises.unlink(filePath).catch(() => {})));
}

// File filter for images
const imageFilter = (req, file, cb) => {
    const allowedMimes = [
        'image/jpeg',
        'image/jpg',
        'image/png',
        'image/gif',
        'image/webp'
    ];
    
    if (allowedMimes.includes(file.mimetype)) {
        cb(null, true);
    } else {
        cb(new Error('Invalid file type. Only JPG, PNG, GIF, and WEBP images are allowed.'), false);
    }
};

// File filter for documents
const documentFilter = (req, file, cb) => {
    const allowedMimes = [
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'image/jpeg',
        'image/png'
    ];
    
    if (allowedMimes.includes(file.mimetype)) {
        cb(null, true);
    } else {
        cb(new Error('Invalid file type. Only PDF, DOC, DOCX, XLS, XLSX, JPG, and PNG files are allowed.'), false);
    }
};

// Avatar upload configuration (2MB limit, images only)
const avatarUpload = multer({
    storage: storage,
    fileFilter: imageFilter,
    limits: {
        fileSize: 2 * 1024 * 1024, // 2MB
        files: 1
    }
});

// Document upload configuration (10MB limit)
const documentUpload = multer({
    storage: storage,
    fileFilter: documentFilter,
    limits: {
        fileSize: getMaxFileSize(), // 10MB by default (MAX_FILE_SIZE env, bytes)
        files: 1
    }
});

// Multiple files upload (max 5 files, 5MB each)
const multipleUpload = multer({
    storage: storage,
    fileFilter: documentFilter,
    limits: {
        fileSize: 5 * 1024 * 1024, // 5MB per file
        files: 5
    }
});

// Error handler middleware
// Multer may already have written the (partial) file to disk when it raises;
// remove it before responding so rejected uploads leave no orphan behind.
// The no-file path stays synchronous; cleanup is awaited only when a file exists.
const handleMulterError = (err, req, res, next) => {
    const respond = () => {
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({
                success: false,
                error: 'File too large. Maximum size exceeded.'
            });
        }
        if (err.code === 'LIMIT_FILE_COUNT') {
            return res.status(400).json({
                success: false,
                error: 'Too many files. Maximum count exceeded.'
            });
        }
        if (err.code === 'LIMIT_UNEXPECTED_FILE') {
            return res.status(400).json({
                success: false,
                error: 'Unexpected field name in form data.'
            });
        }
        return res.status(400).json({
            success: false,
            error: `Upload error: ${err.message}`
        });
    }
    
    if (err) {
        // Our own file-type rejections are safe to echo; anything else (disk
        // errors etc.) may embed server paths, so log it and reply generically.
        if (typeof err.message === 'string' && err.message.startsWith('Invalid file type')) {
            return res.status(400).json({
                success: false,
                error: err.message
            });
        }
        console.error('Upload failed:', err);
        return res.status(400).json({
            success: false,
            error: 'File upload failed.'
        });
    }

    next();
    };
    if (err && uploadedFilePaths(req).length > 0) {
        cleanupUploadedFiles(req).then(respond, respond);
        return;
    }
    respond();
};

module.exports = {
    avatarUpload,
    documentUpload,
    multipleUpload,
    handleMulterError,
    getMaxFileSize,
    hasValidFileSignature,
    cleanupUploadedFiles,
    uploadedFilePaths
};
