const express = require('express');
const router = express.Router();
const { authMiddleware, roleMiddleware } = require('../middleware/auth');
const { emitToClass } = require('../socket/socket');
const { varyStudentSnapshot } = require('../services/demoData.service');
const cacheService = require('../services/cache.service');
const notificationService = require('../services/notification.service');
const { planAttendance } = require('../services/attendance-planner.service');
const {
  getPortalSnapshotForUser,
  buildAttendanceRouteData
} = require('../services/soa-data.service');
const {
  findOne,
  getRecord,
  createRecord,
  updateRecord,
  listRecords,
  isValidDocId
} = require('../services/firebase-data.service');
const { scopeViolation } = require('../utils/teacher-scope.util');
const { compositeDocId, isAlreadyExists } = require('../utils/doc-id.util');
const { normalizeDateOnly, isFutureDateOnly } = require('../utils/date.util');
const {
  alertThreshold,
  notifyIfBelowThreshold,
  currentThreshold,
  crossedBelowThreshold
} = require('../services/attendance-alerts.service');

const VALID_STATUSES = ['present', 'absent', 'late'];
const MAX_BULK_RECORDS = 300;
const USER_LOOKUP_CHUNK = 30;

function buildAttendanceSummary(records = []) {
  const grouped = new Map();

  for (const record of records) {
    const subject = record.subject || 'General';
    if (!grouped.has(subject)) {
      grouped.set(subject, {
        subject,
        total_classes: 0,
        present_count: 0,
        percentage: 0
      });
    }

    const item = grouped.get(subject);
    item.total_classes += 1;
    if (record.status === 'present' || record.status === 'late') {
      item.present_count += 1;
    }
  }

  return Array.from(grouped.values()).map((item) => ({
    ...item,
    percentage: item.total_classes
      ? Number(((item.present_count * 100) / item.total_classes).toFixed(2))
      : 0
  }));
}

function sortAttendanceRecords(records = []) {
  return [...records].sort((left, right) => String(right.date || '').localeCompare(String(left.date || '')));
}

function asRegNumberString(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

// Mirrors ai.routes.js (audit F5): only server-written portal fields on the
// owner's own users doc may act as a registration-number lookup key. Token
// claims and the top-level registration_number field are client-claimed at
// open registration and must never unlock a snapshot.
function portalRegistrationNumberOf(userData) {
  if (!userData || typeof userData !== 'object') return undefined;
  return asRegNumberString(userData.portalRegistrationNumber)
    || asRegNumberString(userData.profile && (userData.profile.registrationNumber || userData.profile.registration_number))
    || asRegNumberString(userData.portalData && userData.portalData.profile && userData.portalData.profile.registrationNumber)
    || undefined;
}

function snapshotRegNumbersOf(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return [];
  const raw = snapshot.rawUserData && typeof snapshot.rawUserData === 'object' ? snapshot.rawUserData : {};
  const candidates = [
    raw.portalRegistrationNumber,
    raw.profile && raw.profile.registration_number,
    raw.profile && raw.profile.registrationNumber,
    snapshot.normalizedData && snapshot.normalizedData.profile && snapshot.normalizedData.profile.registrationNumber,
    snapshot.status && snapshot.status.profileSummary && snapshot.status.profileSummary.registrationNumber
  ];
  return candidates.map(asRegNumberString).filter(Boolean);
}

/**
 * Portal snapshot tier, gated like the AI loader (ai.routes.js F5).
 * ownerId/ownerDoc identify the data subject whose snapshot may be read:
 * the caller themselves for self reads, or the already-authorized target
 * student for teacher/admin reads. The lookup is keyed by the verified
 * owner doc id plus ONLY the owner's server-written portal marker, and
 * the returned snapshot is post-validated because the SQL tier matches
 * `user_id = $1 OR registration_number = $1` for the same key. Accepted:
 * a Firestore hit on the owner's own doc, or any tier whose registration
 * numbers include the owner's verified portal marker. Otherwise null
 * (callers fall back to the empty result, as for a missing snapshot).
 */
async function getOwnedPortalSnapshot({ ownerId, ownerDoc } = {}) {
  const resolvedOwnerId = ownerId === undefined || ownerId === null ? '' : String(ownerId);
  const resolvedOwnerDoc = ownerDoc
    || (resolvedOwnerId ? await getRecord('users', resolvedOwnerId).catch(() => null) : null);
  const verifiedPortalRegNumber = portalRegistrationNumberOf(resolvedOwnerDoc);
  const snapshot = await getPortalSnapshotForUser({
    userId: resolvedOwnerId || undefined,
    registrationNumber: verifiedPortalRegNumber
  }).catch(() => null);
  if (!snapshot) return null;
  const isOwnSnapshotDoc = Boolean(
    resolvedOwnerId && snapshot.source === 'firestore' && String(snapshot.userId || '') === resolvedOwnerId
  );
  const matchesVerifiedReg = Boolean(
    verifiedPortalRegNumber && snapshotRegNumbersOf(snapshot).includes(verifiedPortalRegNumber)
  );
  return isOwnSnapshotDoc || matchesVerifiedReg ? snapshot : null;
}

async function loadAttendanceData(studentId, useCache = true, snapshotOwner = null) {
  if (useCache) {
    const cached = await cacheService.getAttendance(studentId);
    if (cached) {
      return cached;
    }
  }

  const attendance = sortAttendanceRecords(await listRecords('attendance', {
    filters: [{ field: 'student_id', value: studentId }]
  }));

  let data;
  if (attendance.length > 0) {
    data = {
      records: attendance,
      summary: buildAttendanceSummary(attendance),
      source: 'firebase'
    };
  } else {
    const snapshot = await getOwnedPortalSnapshot(snapshotOwner || { ownerId: studentId });
    const fallbackData = buildAttendanceRouteData(snapshot && snapshot.normalizedData);
    data = fallbackData.summary.length
      ? fallbackData
      : { records: [], summary: [], source: 'none' };
  }

  await cacheService.setAttendance(studentId, data, null, 300);
  return data;
}

function normalizeStatus(status) {
  const value = typeof status === 'string' ? status.trim().toLowerCase() : '';
  return VALID_STATUSES.includes(value) ? value : null;
}

/**
 * Validate the fields shared by single and bulk marking.
 * Returns { error } or { subject, date }.
 */
function validateSessionFields(body) {
  const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
  if (!subject || subject.length > 120) {
    return { error: 'subject is required (max 120 characters)' };
  }

  const date = normalizeDateOnly(body.date);
  if (!date) {
    return { error: 'date must be a valid date' };
  }
  if (isFutureDateOnly(date)) {
    return { error: 'date cannot be in the future' };
  }

  return { subject, date };
}

/**
 * Create or update one attendance row; returns the previous status (or null).
 */
async function upsertAttendance(student, subject, date, status, remarks, markedBy, existing) {
  const payload = {
    student_id: student.id,
    subject,
    date,
    status,
    remarks: remarks || null,
    marked_by: markedBy,
    department: student.department || null,
    year: student.year ?? null,
    section: student.section || null
  };

  if (existing) {
    await updateRecord('attendance', existing.id, payload);
    return existing.status || null;
  }

  // One record per (student, subject, date): the deterministic id, created
  // exclusively, stops a double-click or two teachers marking at once from
  // inserting two rows (which would double-count the class).
  const id = compositeDocId('att', student.id, subject, date);
  try {
    await createRecord('attendance', payload, { id, exclusive: true });
    return null;
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
    const current = await getRecord('attendance', id);
    await updateRecord('attendance', id, payload);
    return (current && current.status) || null;
  }
}

async function afterAttendanceChange(student, { subject, date, status, previousStatus }) {
  try {
    // Awaited so a read right after this write cannot be served the stale copy.
    await cacheService.invalidateAttendance(student.id);
  } catch (error) {
    console.warn('Attendance cache invalidation failed:', error.message);
  }

  await notifyIfBelowThreshold({
    studentId: student.id,
    subject,
    date,
    status,
    previousStatus
  });
}

// Bulk variant of notifyIfBelowThreshold with a caller-supplied threshold
// (read once per bulk request instead of once per absent student). Same
// crossing check, notification payload and never-throws policy as the
// service; only the per-student history read remains per student.
async function notifyBulkIfBelowThreshold(
  { studentId, subject, date, status, previousStatus = null },
  getThreshold
) {
  if (status !== 'absent') return { notified: false };

  try {
    const threshold = await getThreshold();
    const records = await listRecords('attendance', {
      filters: [{ field: 'student_id', value: studentId }]
    });
    const result = crossedBelowThreshold(records, { subject, date, previousStatus, threshold });
    if (!result.crossed) return { notified: false, ...result };

    await notificationService.create({
      userId: studentId,
      title: 'Attendance below requirement',
      message: `Your attendance in ${subject} is now ${result.after.toFixed(1)}%, below the ${threshold}% requirement.`,
      type: 'attendance',
      link: '/dashboard/student-attendance.html',
      metadata: { subject, date, percentage: Number(result.after.toFixed(2)), threshold }
    });
    return { notified: true, ...result };
  } catch (error) {
    console.error('Attendance alert failed:', error.message);
    return { notified: false, error: error.message };
  }
}

async function invalidateAnalyticsQuietly() {
  try {
    await cacheService.invalidateAnalytics();
  } catch (error) {
    console.warn('Analytics cache invalidation failed:', error.message);
  }
}

// Mark attendance
router.post('/mark', authMiddleware, roleMiddleware('teacher', 'admin'), async (req, res, next) => {
  try {
    const { student_id, remarks } = req.body;

    const status = normalizeStatus(req.body.status);
    if (!status) {
      return res.status(400).json({
        success: false,
        message: `Invalid attendance status. Valid values are: ${VALID_STATUSES.join(', ')}`
      });
    }

    const session = validateSessionFields(req.body);
    if (session.error) {
      return res.status(400).json({ success: false, message: session.error });
    }
    const { subject, date } = session;

    if (!student_id || !isValidDocId(student_id)) {
      return res.status(400).json({
        success: false,
        message: 'student_id is required'
      });
    }

    const student = await getRecord('users', student_id);
    if (!student || student.role !== 'student') {
      return res.status(404).json({
        success: false,
        message: 'Student not found'
      });
    }

    const violation = scopeViolation(req.user, student.department);
    if (violation) {
      return res.status(violation.status).json({ success: false, message: violation.message });
    }

    const existing = await findOne('attendance', {
      filters: [
        { field: 'student_id', value: student.id },
        { field: 'subject', value: subject },
        { field: 'date', value: date }
      ]
    });

    const previousStatus = await upsertAttendance(student, subject, date, status, remarks, req.user.id, existing);
    await afterAttendanceChange(student, { subject, date, status, previousStatus });
    await invalidateAnalyticsQuietly();

    if (student.department && student.year && student.section) {
      emitToClass(student.department, student.year, student.section, 'attendance:update', {
        student_id: student.id,
        subject,
        date,
        status
      });
    }

    res.json({ success: true, message: 'Attendance marked successfully' });
  } catch (error) {
    next(error);
  }
});

// Mark a whole class session in one request
router.post('/mark-bulk', authMiddleware, roleMiddleware('teacher', 'admin'), async (req, res, next) => {
  try {
    const session = validateSessionFields(req.body);
    if (session.error) {
      return res.status(400).json({ success: false, message: session.error });
    }
    const { subject, date } = session;

    const records = req.body.records;
    if (!Array.isArray(records) || records.length === 0) {
      return res.status(400).json({ success: false, message: 'records must be a non-empty array' });
    }
    if (records.length > MAX_BULK_RECORDS) {
      return res.status(400).json({
        success: false,
        message: `A single request can mark at most ${MAX_BULK_RECORDS} students`
      });
    }

    const defaultStatus = req.body.defaultStatus === undefined ? null : normalizeStatus(req.body.defaultStatus);
    if (req.body.defaultStatus !== undefined && !defaultStatus) {
      return res.status(400).json({
        success: false,
        message: `Invalid defaultStatus. Valid values are: ${VALID_STATUSES.join(', ')}`
      });
    }

    // Last entry wins if a student is listed twice.
    const requested = new Map();
    const rejected = [];
    for (const entry of records) {
      const studentId = entry && entry.student_id !== undefined ? String(entry.student_id) : '';
      const status = normalizeStatus(entry?.status) || defaultStatus;
      if (!isValidDocId(studentId)) {
        rejected.push({ student_id: studentId || null, error: 'student_id is required' });
      } else if (!status) {
        rejected.push({ student_id: studentId, error: `status must be one of ${VALID_STATUSES.join(', ')}` });
      } else {
        requested.set(studentId, { status, remarks: entry.remarks });
      }
    }

    const ids = Array.from(requested.keys());
    const students = new Map();
    for (let index = 0; index < ids.length; index += USER_LOOKUP_CHUNK) {
      const chunk = ids.slice(index, index + USER_LOOKUP_CHUNK);
      const found = await listRecords('users', { filters: [{ field: 'id', op: 'in', value: chunk }] });
      found.forEach((user) => students.set(user.id, user));
    }

    // One query for the whole session instead of one per student.
    const existingRows = await listRecords('attendance', {
      filters: [
        { field: 'subject', value: subject },
        { field: 'date', value: date }
      ]
    });
    const existingByStudent = new Map(existingRows.map((row) => [row.student_id, row]));

    let marked = 0;
    const markedStudentIds = [];
    // Read the alert threshold at most once for the whole request, and
    // only if an absent student actually triggers the alert check.
    let thresholdPromise = null;
    const getThresholdOnce = () => {
      if (!thresholdPromise) {
        thresholdPromise = currentThreshold().catch((error) => {
          // Clear the cached promise so the next absent student (or the
          // next bulk request) retries the read instead of reusing this
          // rejection for the rest of the request. Mirrors
          // currentThreshold()'s own fallback: use the env/default
          // threshold for this call rather than failing the alert check.
          thresholdPromise = null;
          console.warn(
            'Attendance threshold lookup failed; using default threshold:',
            (error && error.message) || error
          );
          return alertThreshold();
        });
      }
      return thresholdPromise;
    };
    for (const [studentId, { status, remarks }] of requested) {
      const student = students.get(studentId);
      if (!student || student.role !== 'student') {
        rejected.push({ student_id: studentId, error: 'Student not found' });
        continue;
      }
      const violation = scopeViolation(req.user, student.department);
      if (violation) {
        rejected.push({ student_id: studentId, error: violation.message });
        continue;
      }

      try {
        const previousStatus = await upsertAttendance(
          student, subject, date, status, remarks, req.user.id, existingByStudent.get(student.id)
        );
        markedStudentIds.push(student.id);
        await notifyBulkIfBelowThreshold(
          { studentId: student.id, subject, date, status, previousStatus },
          getThresholdOnce
        );
        if (student.department && student.year && student.section) {
          emitToClass(student.department, student.year, student.section, 'attendance:update', {
            student_id: student.id,
            subject,
            date,
            status
          });
        }
        marked += 1;
      } catch (error) {
        rejected.push({ student_id: studentId, error: error.message });
      }
    }

    // One awaited batch pass over the marked students (still before the
    // response), instead of a sequential pattern-delete per student.
    await Promise.all(markedStudentIds.map(async (markedId) => {
      try {
        await cacheService.invalidateAttendance(markedId);
      } catch (error) {
        console.warn('Attendance cache invalidation failed:', error.message);
      }
    }));

    await invalidateAnalyticsQuietly();

    const httpStatus = marked === 0 ? 400 : 200;
    res.status(httpStatus).json({
      success: marked > 0,
      message: `Marked ${marked} of ${marked + rejected.length} students`,
      data: { subject, date, marked, rejected }
    });
  } catch (error) {
    next(error);
  }
});

// Students below the attendance requirement (teacher / admin)
router.get('/at-risk', authMiddleware, roleMiddleware('teacher', 'admin'), async (req, res, next) => {
  try {
    const parsedThreshold = Number(req.query.threshold);
    const threshold = req.query.threshold !== undefined && Number.isFinite(parsedThreshold)
      ? Math.min(100, Math.max(1, parsedThreshold))
      : alertThreshold();

    // A teacher sees their own department's students only (never another's, by query).
    if (req.user.role === 'teacher' && req.query.department
      && String(req.query.department) !== String(req.user.department)) {
      return res.status(403).json({ success: false, message: 'You can only view students in your own department' });
    }
    const department = req.user.role === 'teacher' ? req.user.department : (req.query.department || req.user.department);
    if (!department) {
      return res.status(400).json({
        success: false,
        message: 'department is required (your account has no default department)'
      });
    }

    const filters = [{ field: 'department', value: String(department) }];
    if (req.query.year !== undefined && req.query.year !== '') {
      const year = Number(req.query.year);
      if (!Number.isInteger(year)) {
        return res.status(400).json({ success: false, message: 'year must be a whole number' });
      }
      filters.push({ field: 'year', value: year });
    }
    if (req.query.section) filters.push({ field: 'section', value: String(req.query.section) });
    if (req.query.subject) filters.push({ field: 'subject', value: String(req.query.subject) });

    const records = await listRecords('attendance', { filters });

    const byStudent = new Map();
    for (const record of records) {
      if (!record.student_id) continue;
      const subjects = byStudent.get(record.student_id) || new Map();
      const item = subjects.get(record.subject || 'General') || { attended: 0, total: 0 };
      item.total += 1;
      if (record.status === 'present' || record.status === 'late') item.attended += 1;
      subjects.set(record.subject || 'General', item);
      byStudent.set(record.student_id, subjects);
    }

    const flagged = [];
    for (const [studentId, subjects] of byStudent) {
      const lowSubjects = [];
      let attended = 0;
      let total = 0;
      for (const [subject, item] of subjects) {
        attended += item.attended;
        total += item.total;
        const percent = (item.attended * 100) / item.total;
        if (percent < threshold) {
          lowSubjects.push({
            subject,
            attended: item.attended,
            total: item.total,
            percentage: Number(percent.toFixed(2))
          });
        }
      }
      if (lowSubjects.length > 0) {
        flagged.push({
          student_id: studentId,
          overallPercentage: Number(((attended * 100) / total).toFixed(2)),
          subjects: lowSubjects.sort((left, right) => left.percentage - right.percentage)
        });
      }
    }

    // Attach names with chunked `in` lookups instead of reading every user.
    const names = new Map();
    const flaggedIds = flagged.map((item) => item.student_id);
    for (let index = 0; index < flaggedIds.length; index += USER_LOOKUP_CHUNK) {
      const chunk = flaggedIds.slice(index, index + USER_LOOKUP_CHUNK);
      const users = await listRecords('users', { filters: [{ field: 'id', op: 'in', value: chunk }] });
      users.forEach((user) => names.set(user.id, user));
    }

    const students = flagged
      .map((item) => ({
        ...item,
        name: names.get(item.student_id)?.name || null,
        registration_number: names.get(item.student_id)?.registration_number || item.student_id
      }))
      .sort((left, right) => left.overallPercentage - right.overallPercentage);

    res.json({ success: true, threshold, count: students.length, students });
  } catch (error) {
    next(error);
  }
});

// Get student attendance
router.get('/student/:id', authMiddleware, async (req, res, next) => {
  try {
    const studentId = req.params.id;

    if (req.user.role === 'student' && studentId !== String(req.user.id) && studentId !== String(req.user.registration_number)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied - students can only view their own attendance'
      });
    }

    if (!isValidDocId(studentId)) {
      return res.status(400).json({ success: false, message: 'Invalid student id' });
    }

    // Resolve the data subject to a verified users doc before ANY read
    // (cache, Firestore, or portal snapshot). The :id param may be a doc id
    // or, for self reads, the caller's own registration_number. Resolving
    // registration numbers through the users collection is what lets the
    // teacher department check run for reg-number params too: previously a
    // getRecord(users, registrationNumber) miss skipped scopeViolation and
    // the cache/Firestore lookup keyed by the raw param leaked another
    // department student's attendance. Students always read as their
    // verified id, never the :id param / claimed registration number.
    let targetUser = null;
    let effectiveStudentId = studentId;
    if (req.user.role === 'student') {
      effectiveStudentId = String(req.user.id || '');
    } else if (req.user.role === 'teacher' || req.user.role === 'admin') {
      targetUser = await getRecord('users', studentId);
      if (!targetUser) {
        targetUser = await findOne('users', {
          filters: [{ field: 'registration_number', value: studentId }]
        }).catch(() => null);
      }
      if (req.user.role === 'teacher') {
        if (!targetUser || targetUser.role !== 'student') {
          return res.status(404).json({ success: false, message: 'Student not found' });
        }
        const violation = scopeViolation(req.user, targetUser.department);
        if (violation) {
          return res.status(violation.status).json({ success: false, message: violation.message });
        }
      }
      if (targetUser) effectiveStudentId = String(targetUser.id || studentId);
    } else {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    const snapshotOwner = req.user.role === 'student'
      ? { ownerId: effectiveStudentId }
      : { ownerId: effectiveStudentId, ownerDoc: targetUser || undefined };
    const data = await loadAttendanceData(effectiveStudentId, !req.variationSeed, snapshotOwner);

    if (req.variationSeed) {
      const varied = varyStudentSnapshot({ summary: data.summary || [] }, req.variationSeed);
      return res.json({
        success: true,
        data: {
          records: data.records || [],
          summary: varied.summary || data.summary || [],
          source: data.source
        }
      });
    }

    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

// Get attendance summary for charts and visualizations
router.get('/summary', authMiddleware, async (req, res, next) => {
  try {
    const userId = req.user.id;
    const allRecords = sortAttendanceRecords(await listRecords('attendance', {
      filters: [{ field: 'student_id', value: userId }]
    }));

    const twelveWeeksAgo = new Date();
    twelveWeeksAgo.setDate(twelveWeeksAgo.getDate() - 84);

    const heatmapData = allRecords
      .filter((record) => {
        const timestamp = Date.parse(record.date || '');
        return !Number.isNaN(timestamp) && timestamp >= twelveWeeksAgo.getTime();
      })
      .map((record) => {
        const date = new Date(record.date);
        return {
          date: record.date,
          // Dates are calendar days (UTC midnight): read the weekday in UTC too
          dayOfWeek: date.getUTCDay(),
          status: record.status
        };
      });

    const subjectWise = buildAttendanceSummary(allRecords)
      .map((item) => ({
        subject: item.subject,
        total: item.total_classes,
        present: item.present_count,
        absent: item.total_classes - item.present_count,
        percentage: item.percentage
      }))
      .sort((left, right) => left.percentage - right.percentage);

    const overall = {
      totalClasses: allRecords.length,
      present: allRecords.filter((record) => record.status === 'present' || record.status === 'late').length,
      absent: allRecords.filter((record) => record.status === 'absent').length
    };
    overall.percentage = overall.totalClasses
      ? Number(((overall.present * 100) / overall.totalClasses).toFixed(2))
      : 0;

    res.json({
      success: true,
      data: {
        heatmapData,
        subjectWise,
        overall
      }
    });
  } catch (error) {
    next(error);
  }
});

router.get('/bunk-plan', authMiddleware, async (req, res, next) => {
  try {
    const parsedThreshold = Number(req.query.threshold);
    const threshold = Number.isFinite(parsedThreshold)
      ? Math.min(100, Math.max(1, parsedThreshold))
      : 75;
    const data = await loadAttendanceData(String(req.user.id), true, { ownerId: String(req.user.id || '') });
    const subjects = [];
    for (const item of data.summary || []) {
      if (!item || !(item.total_classes > 0)) continue;
      const attended = item.present_count;
      const total = item.total_classes;
      // Portal summaries can carry fractional (or otherwise non-integer)
      // counts, which planAttendance rejects with a TypeError. Skip just
      // that row instead of failing the whole response with a 500.
      if (!Number.isInteger(attended) || !Number.isInteger(total)) {
        console.warn(
          `Skipping bunk-plan subject "${item.subject}" with non-integer attendance counts (attended=${attended}, total=${total})`
        );
        continue;
      }
      let plan;
      try {
        // planAttendance mirrors the former inline math exactly (same 1e-9
        // epsilon, null at a 100% target); the response fields are unchanged.
        plan = planAttendance({ attended, held: total }, threshold);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        console.warn(`Skipping bunk-plan subject "${item.subject}": ${error.message}`);
        continue;
      }

      subjects.push({
        subject: item.subject,
        attended,
        total,
        percentage: item.percentage,
        canMiss: plan.canMiss,
        recoverNeeded: plan.recoverNeeded
      });
    }

    const totalAttended = subjects.reduce((sum, item) => sum + item.attended, 0);
    const totalClasses = subjects.reduce((sum, item) => sum + item.total, 0);
    const overallPercentage = totalClasses
      ? Number(((totalAttended * 100) / totalClasses).toFixed(2))
      : 0;

    res.json({
      success: true,
      threshold,
      subjects,
      overallPercentage
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
