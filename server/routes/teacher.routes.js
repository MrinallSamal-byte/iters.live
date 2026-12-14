const express = require('express');
const router = express.Router();
const { authMiddleware: auth, roleMiddleware } = require('../middleware/auth');
const { analyticsCacheMiddleware } = require('../middleware/cache.middleware');
const { isFirebaseAdminReady } = require('../database/firebase');
const {
  createRecord,
  listRecords
} = require('../services/firebase-data.service');
const { currentThreshold } = require('../services/attendance-alerts.service');

// ponytail: /questions CRUD + /quizzes endpoints deleted — duplicated question-bank.routes.js
// (same `question_bank` collection, divergent schema) with zero client callers;
// client uses /api/question-bank and web uses /api/teacher/rubrics only.

const teacherOnly = roleMiddleware('teacher', 'admin');

function toNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function round1(value) {
  return Number(value.toFixed(1));
}

function gradeLabel(percentage) {
  if (percentage >= 90) return 'A+';
  if (percentage >= 80) return 'A';
  if (percentage >= 70) return 'B+';
  if (percentage >= 60) return 'B';
  if (percentage >= 50) return 'C';
  if (percentage >= 40) return 'D';
  return 'F';
}

const IN_QUERY_CHUNK = 30;

/**
 * Ids of the assignments this user manages: a teacher's own, or null for an
 * admin (null = no restriction).
 */
async function ownedAssignmentIds(user) {
  if (user.role === 'admin') return null;
  const owned = await listRecords('assignments', {
    filters: [{ field: 'created_by', value: String(user.id) }]
  });
  return owned.map((assignment) => assignment.id);
}

/**
 * Submissions for the given assignments (null = all), optionally filtered.
 */
async function loadSubmissions(assignmentIds, extraFilters = []) {
  if (assignmentIds === null) {
    return listRecords('assignment_submissions', {
      filters: extraFilters,
      orderBy: [{ field: 'submitted_at', direction: 'desc' }]
    });
  }

  const rows = [];
  for (let index = 0; index < assignmentIds.length; index += IN_QUERY_CHUNK) {
    rows.push(...await listRecords('assignment_submissions', {
      filters: [
        { field: 'assignment_id', op: 'in', value: assignmentIds.slice(index, index + IN_QUERY_CHUNK) },
        ...extraFilters
      ]
    }));
  }
  return rows.sort((left, right) => String(right.submitted_at || '').localeCompare(String(left.submitted_at || '')));
}

router.get('/rubrics', auth, teacherOnly, async (req, res) => {
  try {
    const rubrics = await listRecords('rubrics', {
      orderBy: [{ field: 'created_at', direction: 'desc' }]
    });

    const ownRubrics = rubrics.filter((item) =>
      String(item.teacher_id || item.created_by || '') === String(req.user.id));

    res.json({ success: true, rubrics: ownRubrics });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to fetch rubrics' });
  }
});

router.post('/rubrics', auth, teacherOnly, async (req, res) => {
  try {
    const { name, description, criteria } = req.body;

    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) {
      return res.status(400).json({ success: false, error: 'name is required (1-120 characters)' });
    }
    const criteriaList = Array.isArray(criteria) ? criteria : [];
    // Each criterion is read as an object below: null or a bare value used to
    // throw a TypeError and surface as a 500 that echoed the internal message.
    if (criteriaList.length > 50 || criteriaList.some((criterion) => !criterion || typeof criterion !== 'object' || Array.isArray(criterion)
      || (criterion.levels !== undefined && (!Array.isArray(criterion.levels) || criterion.levels.some((level) => !level || typeof level !== 'object'))))) {
      return res.status(400).json({ success: false, error: 'criteria must be a list of up to 50 objects with an optional levels list' });
    }
    const totalPoints = criteriaList.reduce((sum, criterion) => {
      const levels = Array.isArray(criterion.levels) ? criterion.levels : [];
      const levelMax = levels.reduce((max, level) => Math.max(max, toNumber(level.points, 0)), 0);
      return sum + levelMax;
    }, 0);

    if (!isFirebaseAdminReady) return res.status(503).json({ success: false, error: 'Rubric creation requires database configuration' });

    const record = await createRecord('rubrics', {
      teacher_id: String(req.user.id),
      created_by: String(req.user.id),
      name: name.trim(),
      description: description || null,
      criteria: criteriaList,
      total_points: totalPoints
    });

    res.json({ success: true, rubricId: record.id });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to create rubric' });
  }
});

// 'pending' = submitted but not yet graded (stored status is 'submitted')
// Key is analytics:{role}:{userId}:{url} (per teacher, after auth), and
// attendance/marks writes invalidate the whole analytics: pattern.
router.get('/stats', auth, teacherOnly, analyticsCacheMiddleware(60), async (req, res, next) => {
  try {
    // A teacher sees their own department; an admin sees the whole institution.
    // A teacher with no department on record sees no student data at all
    // (mirrors teacher-scope/bulk-export policy): only the count of pending
    // submissions to their own assignments, which is ownership-scoped below.
    const hasDepartmentScope = req.user.role !== 'teacher' || Boolean(req.user.department);
    const scope = req.user.role === 'teacher' && req.user.department
      ? [{ field: 'department', value: req.user.department }]
      : [];

    const ownAssignmentIds = await ownedAssignmentIds(req.user);
    const [students, attendance, submissions, marks] = await Promise.all([
      hasDepartmentScope
        ? listRecords('users', { filters: [{ field: 'role', value: 'student' }, ...scope] })
        : Promise.resolve([]),
      hasDepartmentScope ? listRecords('attendance', { filters: scope }) : Promise.resolve([]),
      loadSubmissions(ownAssignmentIds, [{ field: 'status', value: 'submitted' }]),
      hasDepartmentScope ? listRecords('marks', { filters: scope }) : Promise.resolve([])
    ]);

    const attendanceByStudent = new Map();
    for (const record of attendance) {
      const item = attendanceByStudent.get(record.student_id) || { total: 0, present: 0 };
      item.total += 1;
      if (record.status === 'present' || record.status === 'late') item.present += 1;
      attendanceByStudent.set(record.student_id, item);
    }
    const studentRates = Array.from(attendanceByStudent.values())
      .map((item) => (item.total ? (item.present * 100) / item.total : 0));
    const avgAttendance = studentRates.length ? round1(studentRates.reduce((sum, rate) => sum + rate, 0) / studentRates.length) : 0;

    let marksPercentSum = 0;
    let marksPercentCount = 0;
    const marksByStudent = new Map();
    for (const mark of marks) {
      const total = toNumber(mark.total_marks, 0);
      if (total <= 0) continue;
      const percent = (toNumber(mark.marks_obtained, 0) / total) * 100;
      marksPercentSum += percent;
      marksPercentCount += 1;
      const list = marksByStudent.get(mark.student_id) || [];
      list.push(percent);
      marksByStudent.set(mark.student_id, list);
    }
    const classAverage = marksPercentCount ? round1(marksPercentSum / marksPercentCount) : 0;

    const byDate = new Map();
    for (const record of attendance) {
      const day = String(record.date || '').slice(0, 10);
      if (!day) continue;
      const item = byDate.get(day) || { total: 0, present: 0 };
      item.total += 1;
      if (record.status === 'present' || record.status === 'late') item.present += 1;
      byDate.set(day, item);
    }
    const attendanceTrend = Array.from(byDate.entries())
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(-7)
      .map(([date, item]) => ({ date, percent: item.total ? round1((item.present * 100) / item.total) : 0 }));

    const gradeCounts = new Map();
    for (const percents of marksByStudent.values()) {
      const label = gradeLabel(percents.reduce((sum, pct) => sum + pct, 0) / percents.length);
      gradeCounts.set(label, (gradeCounts.get(label) || 0) + 1);
    }
    const gradeDistribution = ['A+', 'A', 'B+', 'B', 'C', 'D', 'F']
      .map((grade) => ({ grade, count: gradeCounts.get(grade) || 0 }));

    res.json({
      success: true,
      stats: {
        totalStudents: students.length,
        avgAttendance,
        pendingSubmissions: submissions.length,
        classAverage,
        attendanceTrend,
        gradeDistribution
      }
    });
  } catch (error) {
    next(error);
  }
});

// Students need attention (attendance-only v1: marks are deliberately not
// included — a low-marks signal can be layered on later without changing
// this shape). Deterministic, no AI: per-student (present+late)/total over
// the teacher's department, flagged strictly below the shared attendance
// threshold (admin Settings > ATTENDANCE_ALERT_THRESHOLD env > default 75,
// via currentThreshold), worst-first, capped at 50. Students with no
// attendance rows are not flagged (no % can be computed for them).
// Rows written by the attendance routes carry a denormalised `department`
// (upsertAttendance), so — like /stats above — one department-filtered
// attendance read suffices; results are still intersected with the
// department's student records so a stale/wrong department on a row can
// never leak another department's student. A teacher with no department
// sees no student data, with a reason (mirrors /stats).
// Key is analytics:{role}:{userId}:{url} (per teacher, after auth), and
// attendance writes invalidate the whole analytics: pattern.
router.get('/at-risk', auth, teacherOnly, analyticsCacheMiddleware(300), async (req, res, next) => {
  try {
    const threshold = await currentThreshold();

    const hasDepartmentScope = req.user.role !== 'teacher' || Boolean(req.user.department);
    if (!hasDepartmentScope) {
      return res.json({
        success: true,
        data: [],
        threshold,
        reason: 'Teacher has no department on record'
      });
    }
    const scope = req.user.role === 'teacher' && req.user.department
      ? [{ field: 'department', value: req.user.department }]
      : [];

    const [students, attendance] = await Promise.all([
      listRecords('users', { filters: [{ field: 'role', value: 'student' }, ...scope] }),
      listRecords('attendance', { filters: scope })
    ]);

    const studentById = new Map(students.map((student) => [String(student.id), student]));

    const attendanceByStudent = new Map();
    for (const record of attendance) {
      const studentId = String(record.student_id || '');
      if (!studentById.has(studentId)) continue;
      const item = attendanceByStudent.get(studentId) || { present: 0, total: 0 };
      item.total += 1;
      if (record.status === 'present' || record.status === 'late') item.present += 1;
      attendanceByStudent.set(studentId, item);
    }

    const flagged = [];
    for (const [studentId, item] of attendanceByStudent) {
      if (!item.total) continue;
      const percent = (item.present * 100) / item.total;
      // Flag on the raw percentage, not the rounded display value, so a
      // 74.96% student is still below a 75% requirement.
      if (percent >= threshold) continue;
      const student = studentById.get(studentId);
      flagged.push({
        id: studentId,
        name: student.name || student.registration_number || studentId,
        reg: student.registration_number || studentId,
        attendancePercent: round1(percent),
        present: item.present,
        total: item.total,
        rawPercent: percent
      });
    }

    flagged.sort((left, right) =>
      (left.rawPercent - right.rawPercent)
      || (right.total - left.total)
      || String(left.name).localeCompare(String(right.name))
      || String(left.id).localeCompare(String(right.id)));

    const data = flagged.slice(0, 50).map(({ rawPercent, ...row }) => row);
    res.json({ success: true, data, threshold });
  } catch (error) {
    next(error);
  }
});

router.get('/submissions', auth, teacherOnly, async (req, res, next) => {
  try {
    const status = req.query.status;
    const filters = [];
    if (status) filters.push({ field: 'status', value: status === 'pending' ? 'submitted' : String(status) });

    // Only submissions to the caller's own assignments (admins: all).
    const assignmentIds = await ownedAssignmentIds(req.user);
    const submissions = await loadSubmissions(assignmentIds, filters);

    const assignmentIdsInUse = Array.from(new Set(submissions.map((item) => item.assignment_id)));
    const studentIdsInUse = Array.from(new Set(submissions.map((item) => String(item.student_id))));

    const lookup = async (collection, ids) => {
      const found = new Map();
      for (let index = 0; index < ids.length; index += IN_QUERY_CHUNK) {
        const rows = await listRecords(collection, {
          filters: [{ field: 'id', op: 'in', value: ids.slice(index, index + IN_QUERY_CHUNK) }]
        });
        rows.forEach((row) => found.set(String(row.id), row));
      }
      return found;
    };

    const [assignmentById, userById] = await Promise.all([
      lookup('assignments', assignmentIdsInUse),
      lookup('users', studentIdsInUse)
    ]);

    const data = submissions.map((submission) => {
      const assignment = assignmentById.get(String(submission.assignment_id)) || {};
      const student = userById.get(String(submission.student_id)) || {};
      return {
        id: submission.id,
        assignment_id: submission.assignment_id,
        student_id: submission.student_id,
        assignment_title: assignment.title || 'Assignment',
        subject: assignment.subject || null,
        student_name: student.name || submission.student_id,
        student_reg: student.registration_number || '',
        submitted_at: submission.submitted_at || null,
        is_late: Boolean(submission.is_late),
        status: submission.status
      };
    });

    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
