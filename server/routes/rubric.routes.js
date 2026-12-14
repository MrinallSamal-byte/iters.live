const express = require('express');
const router = express.Router();
const { body, param, validationResult } = require('express-validator');
const { authMiddleware, roleMiddleware } = require('../middleware/auth');
const {
  createRecord,
  getRecord,
  listRecords,
  updateRecord
} = require('../services/firebase-data.service');
const { isFirebaseAdminReady } = require('../database/firebase');

function handleValidation(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }
  return null;
}

router.post(
  '/',
  authMiddleware,
  roleMiddleware('teacher', 'admin'),
  [
    body('assignment_id').notEmpty(),
    body('name').isString().isLength({ min: 1, max: 100 }),
    body('criteria').isArray({ min: 1 }).withMessage('criteria must be an array')
  ],
  async (req, res) => {
    const err = handleValidation(req, res); if (err) return;
    try {
      if (!isFirebaseAdminReady) return res.status(503).json({ success: false, message: 'Rubric creation requires database configuration' });
      // A rubric is attached to an assignment: it must exist, and a teacher may only
      // grade against their own assignments (admins may use any).
      const assignment = await getRecord('assignments', String(req.body.assignment_id));
      if (!assignment) {
        return res.status(404).json({ success: false, message: 'Assignment not found' });
      }
      if (req.user.role !== 'admin' && String(assignment.created_by) !== String(req.user.id)) {
        return res.status(403).json({ success: false, message: 'You can only create rubrics for your own assignments' });
      }

      const record = await createRecord('rubrics', {
        assignment_id: req.body.assignment_id,
        name: req.body.name,
        criteria: req.body.criteria,
        created_by: req.user.id
      });
      res.status(201).json({ success: true, data: { id: record.id } });
    } catch (error) {
      console.error('Error context:', error);
      res.status(500).json({ success: false, message: 'Failed to create rubric' });
    }
  }
);

router.get('/:assignment_id', authMiddleware, [param('assignment_id').isString().notEmpty()], async (req, res) => {
  const err = handleValidation(req, res); if (err) return;
  try {
    const rows = await listRecords('rubrics', {
      filters: [{ field: 'assignment_id', value: req.params.assignment_id }],
      orderBy: [{ field: 'created_at', direction: 'desc' }],
      limit: 1
    });
    if (rows.length === 0) return res.status(404).json({ success: false, message: 'Rubric not found' });

    // Reading a rubric is scoped like the assignment it grades: the teacher
    // who owns the assignment (or wrote the rubric), a student in that
    // assignment's class (department + year, as assignment reads scope),
    // or an admin. Anyone else gets the same 404 as a missing rubric, so
    // another teacher's or department's grading criteria never leak.
    const rubric = rows[0];
    const assignment = await getRecord('assignments', String(rubric.assignment_id || req.params.assignment_id));
    let allowed = req.user.role === 'admin';
    if (!allowed && assignment) {
      if (req.user.role === 'teacher') {
        allowed = String(assignment.created_by ?? '') === String(req.user.id)
          || String(rubric.created_by ?? '') === String(req.user.id)
          || String(rubric.teacher_id ?? '') === String(req.user.id);
      } else if (req.user.role === 'student') {
        const assignmentYear = assignment.year === null || assignment.year === undefined || assignment.year === ''
          ? null : Number(assignment.year);
        const studentYear = req.user.year === null || req.user.year === undefined || req.user.year === ''
          ? null : Number(req.user.year);
        allowed = Boolean(assignment.department && req.user.department)
          && String(assignment.department) === String(req.user.department)
          && assignmentYear !== null && studentYear !== null
          && Number.isFinite(assignmentYear) && Number.isFinite(studentYear)
          && assignmentYear === studentYear;
      }
    }
    if (!allowed) return res.status(404).json({ success: false, message: 'Rubric not found' });

    res.json({ success: true, data: rubric });
  } catch (error) {
    console.error('Error context:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch rubric' });
  }
});

router.put('/:id', authMiddleware, roleMiddleware('teacher', 'admin'), [
  param('id').isString().notEmpty(),
  body('name').optional().isString().isLength({ min: 1, max: 100 }),
  body('criteria').optional().isArray({ min: 1 })
], async (req, res) => {
  const err = handleValidation(req, res); if (err) return;
  try {
    const existing = await getRecord('rubrics', req.params.id);
    if (!existing) return res.status(404).json({ success: false, message: 'Rubric not found' });
    if (req.user.role !== 'admin' && String(existing.created_by) !== String(req.user.id)) {
      return res.status(403).json({ success: false, message: 'You can only edit your own rubrics' });
    }

    const payload = {};
    if (typeof req.body.name !== 'undefined') payload.name = req.body.name;
    if (typeof req.body.criteria !== 'undefined') payload.criteria = req.body.criteria;

    if (Object.keys(payload).length === 0) {
      return res.json({ success: true, message: 'No changes' });
    }

    await updateRecord('rubrics', req.params.id, payload);
    res.json({ success: true, message: 'Updated' });
  } catch (error) {
    console.error('Error context:', error);
    res.status(500).json({ success: false, message: 'Failed to update rubric' });
  }
});

router.post('/:id/apply', authMiddleware, roleMiddleware('teacher', 'admin'), [param('id').isString().notEmpty()], async (req, res) => {
  const err = handleValidation(req, res); if (err) return;
  try {
    // Not implemented: it used to answer success while doing nothing, which told
    // teachers their submissions had been graded against the rubric.
    res.status(501).json({ success: false, message: 'Applying a rubric to submissions is not available yet' });
  } catch (error) {
    console.error('Error context:', error);
    res.status(500).json({ success: false, message: 'Failed to apply rubric' });
  }
});

module.exports = router;
