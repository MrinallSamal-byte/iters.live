/**
 * Bulk Operations Routes
 * Handles bulk import/export operations
 */

const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fsp = require('fs').promises;
const { body, query, validationResult } = require('express-validator');
const { authMiddleware: authenticate, roleMiddleware: authorize } = require('../middleware/auth');
const bulkOperationsService = require('../services/bulk-operations.service');
const { recordAudit } = require('../services/audit.service');
const { listRecords } = require('../services/firebase-data.service');
const { ensureUploadsDir } = require('../utils/uploads-dir.util');
const { isFirebaseAdminReady } = require('../database/firebase');

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, ensureUploadsDir('bulk'));
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'bulk-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: (req, file, cb) => {
    // .xls (legacy binary Excel) is not readable by ExcelJS, so it is rejected up front.
    const allowedTypes = ['.csv', '.xlsx'];
    const ext = path.extname(file.originalname).toLowerCase();
    
    if (allowedTypes.includes(ext)) {
      cb(null, true);
    } else {
      // 400 rather than 500: the caller picked the wrong file, and 5xx messages are hidden in production.
      const error = new Error('Invalid file type. Only CSV and Excel (.xlsx) files are allowed.');
      error.statusCode = 400;
      cb(error);
    }
  }
});

/**
 * Failures that are the caller's fault (bad file, too many rows) carry a
 * statusCode and a message that is safe to show; everything else is a generic 500.
 */
function sendImportError(res, error, fallbackMessage) {
  console.error(fallbackMessage, error);
  const status = error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
  res.status(status).json({
    success: false,
    message: status === 500 ? fallbackMessage : error.message
  });
}

function unlinkUpload(req) {
  if (req.file) {
    fsp.unlink(req.file.path).catch(() => {});
  }
}

const IMPORT_LOOKUP_CHUNK = 30;

/**
 * Department gate for teacher imports. The single-entry attendance/marks
 * endpoints refuse other-department students (teacher-scope), but the bulk
 * service only received a teacher id and checked that each row named a
 * student — so a CSE teacher could import marks/attendance for ECE students
 * wholesale. The route therefore reads the file's student ids (via the
 * service's own parsers) and refuses the whole import when the caller is a
 * teacher with no department, or any named student belongs to another
 * department. Unknown ids are left for the service to report per-row.
 * Returns a message for a 403, or null when the import may proceed.
 */
async function importScopeViolation(req, fileType) {
  if (req.user.role === 'admin') return null;
  if (!req.user.department) {
    return 'Your account has no department, so imports are unavailable. Ask an administrator to set it.';
  }

  const records = fileType === 'csv'
    ? await bulkOperationsService.parseCSV(req.file.path)
    : await bulkOperationsService.parseExcel(req.file.path);
  const ids = Array.from(new Set(
    records.map((record) => String(record?.student_id ?? '').trim()).filter(Boolean)
  ));

  const byId = new Map();
  for (let index = 0; index < ids.length; index += IMPORT_LOOKUP_CHUNK) {
    const rows = await listRecords('users', {
      filters: [{ field: 'id', op: 'in', value: ids.slice(index, index + IMPORT_LOOKUP_CHUNK) }]
    });
    rows.forEach((row) => byId.set(String(row.id), row));
  }

  for (const id of ids) {
    const student = byId.get(id);
    if (student && student.role === 'student' && String(student.department ?? '') !== String(req.user.department)) {
      return 'This file contains students outside your department. Teachers can only import records for their own department.';
    }
  }
  return null;
}

/**
 * POST /api/bulk/users/import
 * Bulk create users from CSV/Excel file
 */
router.post('/users/import',
  authenticate,
  authorize(['admin']),
  upload.single('file'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: 'No file uploaded'
        });
      }

      if (!isFirebaseAdminReady) {
        return res.status(503).json({ success: false, message: 'Bulk imports require database configuration' });
      }

      const fileType = path.extname(req.file.originalname).toLowerCase() === '.csv' ? 'csv' : 'xlsx';
      const results = await bulkOperationsService.bulkCreateUsers(req.file.path, fileType);

      await recordAudit(req, {
        action: 'bulk_user_import',
        entityType: 'user',
        summary: `${results.success} created, ${results.failed} failed`,
        metadata: { file: req.file.originalname, success: results.success, failed: results.failed }
      });

      // The response carries one-time temporary passwords: nothing may cache it.
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        message: 'Bulk user creation completed',
        data: results
      });
    } catch (error) {
      sendImportError(res, error, 'Failed to import users');
    } finally {
      unlinkUpload(req);
    }
  }
);

/**
 * POST /api/bulk/attendance/import
 * Bulk mark attendance from CSV
 */
router.post('/attendance/import',
  authenticate,
  authorize(['teacher', 'admin']),
  upload.single('file'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: 'No file uploaded'
        });
      }

      if (!isFirebaseAdminReady) {
        return res.status(503).json({ success: false, message: 'Bulk imports require database configuration' });
      }

      const fileType = path.extname(req.file.originalname).toLowerCase() === '.csv' ? 'csv' : 'xlsx';
      const scopeViolation = await importScopeViolation(req, fileType);
      if (scopeViolation) {
        return res.status(403).json({ success: false, message: scopeViolation });
      }
      const results = await bulkOperationsService.bulkMarkAttendance(req.file.path, req.user.id, fileType);

      // Emit socket event for bulk attendance update
      const io = req.app.get('io');
      if (io) {
        io.emit('attendance:bulk-update', {
          teacherId: req.user.id,
          teacherName: req.user.name,
          count: results.success
        });
      }

      await recordAudit(req, {
        action: 'bulk_attendance_import',
        entityType: 'attendance',
        summary: `${results.success} marked, ${results.failed} failed`,
        metadata: { file: req.file.originalname, success: results.success, failed: results.failed }
      });

      res.json({
        success: true,
        message: 'Bulk attendance marking completed',
        data: results
      });
    } catch (error) {
      sendImportError(res, error, 'Failed to import attendance');
    } finally {
      unlinkUpload(req);
    }
  }
);

/**
 * POST /api/bulk/marks/import
 * Bulk upload marks from Excel
 */
router.post('/marks/import',
  authenticate,
  authorize(['teacher', 'admin']),
  upload.single('file'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: 'No file uploaded'
        });
      }

      if (!isFirebaseAdminReady) {
        return res.status(503).json({ success: false, message: 'Bulk imports require database configuration' });
      }

      const fileType = path.extname(req.file.originalname).toLowerCase() === '.csv' ? 'csv' : 'xlsx';
      const scopeViolation = await importScopeViolation(req, fileType);
      if (scopeViolation) {
        return res.status(403).json({ success: false, message: scopeViolation });
      }
      const results = await bulkOperationsService.bulkUploadMarks(req.file.path, req.user.id, fileType);

      // Emit socket event for bulk marks update
      const io = req.app.get('io');
      if (io) {
        io.emit('marks:bulk-update', {
          teacherId: req.user.id,
          teacherName: req.user.name,
          count: results.success
        });
      }

      await recordAudit(req, {
        action: 'bulk_marks_import',
        entityType: 'marks',
        summary: `${results.success} saved, ${results.failed} failed`,
        metadata: { file: req.file.originalname, success: results.success, failed: results.failed }
      });

      res.json({
        success: true,
        message: 'Bulk marks upload completed',
        data: results
      });
    } catch (error) {
      sendImportError(res, error, 'Failed to import marks');
    } finally {
      unlinkUpload(req);
    }
  }
);

/**
 * GET /api/bulk/export
 * Export data to CSV or Excel
 */
router.get('/export',
  authenticate,
  authorize(['teacher', 'admin']),
  [
    query('type').isIn(['users', 'attendance', 'marks']).withMessage('Invalid export type'),
    query('format').isIn(['csv', 'xlsx']).withMessage('Invalid format'),
    query('department').optional().trim(),
    query('year').optional().isInt(),
    query('section').optional().trim(),
    query('startDate').optional().isDate(),
    query('endDate').optional().isDate()
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({
          success: false,
          errors: errors.array()
        });
      }

      const { type, format, year, section, startDate, endDate } = req.query;
      let department = req.query.department;

      if (req.user.role === 'teacher') {
        // The user directory (emails, phones) is admin-only, and a teacher's marks and
        // attendance exports are limited to their own department regardless of the query.
        if (type === 'users') {
          return res.status(403).json({ success: false, message: 'Only administrators can export the user directory' });
        }
        if (!req.user.department) {
          return res.status(403).json({ success: false, message: 'Your account has no department, so exports are unavailable' });
        }
        department = req.user.department;
      }

      const filters = { department, year, section, startDate, endDate };

      let data, contentType, filename;

      if (format === 'csv') {
        data = await bulkOperationsService.exportToCSV(type, filters);
        contentType = 'text/csv';
        filename = `${type}_export_${Date.now()}.csv`;
      } else {
        data = await bulkOperationsService.exportToExcel(type, filters);
        contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        filename = `${type}_export_${Date.now()}.xlsx`;
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(data);
    } catch (error) {
      console.error('Export error:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to export data'
      });
    }
  }
);

/**
 * GET /api/bulk/templates/:type
 * Download template file for bulk import
 */
router.get('/templates/:type',
  authenticate,
  authorize(['teacher', 'admin']),
  async (req, res) => {
    try {
      const { type } = req.params;
      const format = req.query.format || 'csv';

      // The users template feeds the admin-only user import (and the user
      // directory export is admin-only too), so teachers do not get it.
      if (type === 'users' && req.user.role !== 'admin') {
        return res.status(403).json({
          success: false,
          message: 'Only administrators can download the user import template'
        });
      }

      let headers = [];

      switch (type) {
        case 'users':
          headers = ['username', 'email', 'password', 'full_name', 'role', 'department', 'year', 'section', 'phone', 'address'];
          break;
        case 'attendance':
          headers = ['student_id', 'subject', 'date', 'status', 'remarks'];
          break;
        case 'marks':
          headers = ['student_id', 'subject', 'exam_type', 'marks_obtained', 'total_marks', 'exam_date', 'remarks'];
          break;
        default:
          return res.status(400).json({
            success: false,
            message: 'Invalid template type'
          });
      }

      if (format === 'csv') {
        const csv = headers.join(',') + '\n';
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${type}_template.csv"`);
        res.send(csv);
      } else {
        const ExcelJS = require('exceljs');
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Template');
        
        worksheet.columns = headers.map(h => ({
          header: h.replace(/_/g, ' ').toUpperCase(),
          key: h,
          width: 20
        }));

        // Style header
        worksheet.getRow(1).font = { bold: true };
        worksheet.getRow(1).fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FF4CAF50' }
        };

        const buffer = await workbook.xlsx.writeBuffer();
        
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${type}_template.xlsx"`);
        res.send(buffer);
      }
    } catch (error) {
      console.error('Template download error:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to generate template'
      });
    }
  }
);

module.exports = router;
