const express = require('express');
const router = express.Router();
const bcrypt = require('bcrypt');
const { auth, isFirebaseAdminReady } = require('../database/firebase');
const { authMiddleware, roleMiddleware } = require('../middleware/auth');
const { analyticsCacheMiddleware } = require('../middleware/cache.middleware');
const parityService = require('../services/mobile-parity.service');
const notificationService = require('../services/notification.service');
const { recordAudit } = require('../services/audit.service');
const { revokeUserSessions, invalidateLiveUser } = require('../services/session-guard.service');
const { revokeFirebaseRefreshTokens } = require('../services/firebase-auth-sync.service');
const { toSafeCsv } = require('../utils/csv.util');
const { normalizeEmail } = require('../utils/email.util');
const {
  createRecord,
  listRecords,
  getRecord,
  updateRecord,
  deleteRecord,
  countRecords,
  MAX_LIST_LIMIT,
  isValidDocId
} = require('../services/firebase-data.service');

const MAX_PAGE_SIZE = 5000;
const IN_QUERY_CHUNK = 30;
const ROLES = ['student', 'teacher', 'admin'];

// Google sign-in links accounts by email, so one address must map to one account.
async function emailBelongsToAnotherUser(email, exceptId = null) {
  const matches = await listRecords('users', { filters: [{ field: 'email', value: email }], limit: 2 });
  return matches.some((row) => String(row.id) !== String(exceptId));
}
const REGISTRATION_NUMBER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,39}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_NUMBER_PATTERN = /^[+\d][\d\s-]{0,19}$/;

function toNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    registration_number: user.registration_number,
    email: user.email,
    phone_number: user.phone_number || null,
    role: user.role,
    department: user.department || null,
    year: user.year ?? null,
    section: user.section || null,
    is_active: user.is_active !== false,
    created_at: user.created_at || null
  };
}

/**
 * Public shape for a pending file in the approvals queue. Mirrors
 * toPublicFile() in file.routes.js (not exported there) plus the fields
 * the approvals pages read beyond it (department, priority, and the
 * title/type fallbacks they prefer over original_name/category when a
 * legacy record carries them). Server-side paths, stored names and
 * checksums stay internal.
 */
function publicApprovalFile(file, uploadedByName) {
  return {
    id: file.id,
    original_name: file.original_name,
    title: file.title || null,
    category: file.category,
    type: file.type || null,
    subject: file.subject || null,
    description: file.description || null,
    mime_type: file.mime_type || null,
    file_size: file.file_size || 0,
    download_count: file.download_count || 0,
    approved: file.approved === true,
    status: file.status || (file.approved === true ? 'approved' : 'pending'),
    uploaded_by: file.uploaded_by,
    uploaded_by_name: uploadedByName || null,
    department: file.department || null,
    priority: file.priority || null,
    created_at: file.created_at || null,
    download_url: `/api/files/download/${encodeURIComponent(file.id)}`
  };
}

async function findUserOr404(req, res) {
  const user = isValidDocId(req.params.id) ? await getRecord('users', req.params.id) : null;
  if (!user) {
    res.status(404).json({ success: false, message: 'User not found' });
    return null;
  }
  return user;
}

/**
 * Is `user` the only remaining active admin?
 */
async function isLastActiveAdmin(user) {
  if (user.role !== 'admin' || user.is_active === false) return false;
  const admins = await countRecords('users', { filters: [{ field: 'role', value: 'admin' }] });
  if (admins <= 1) return true;
  const inactiveAdmins = await countRecords('users', {
    filters: [{ field: 'role', value: 'admin' }, { field: 'is_active', value: false }]
  });
  return admins - inactiveAdmins <= 1;
}

/**
 * Apply an activation change with the same rules for every endpoint that can do it.
 * Returns { error: {status, message} } or { user }.
 */
async function applyActiveState(req, user, isActive) {
  if (!isActive) {
    if (String(user.id) === String(req.user.id)) {
      return { error: { status: 409, message: 'You cannot deactivate your own account' } };
    }
    if (await isLastActiveAdmin(user)) {
      return { error: { status: 409, message: 'The last active administrator cannot be deactivated' } };
    }
  }

  await updateRecord('users', user.id, { is_active: isActive });
  if (!isActive) {
    // Also end any session issued so far, so re-activating later cannot revive old tokens.
    await revokeUserSessions(user.id);
    await revokeFirebaseRefreshTokens(user.id);
  }
  invalidateLiveUser(user.id);

  await recordAudit(req, {
    action: isActive ? 'user_activate' : 'user_deactivate',
    entityType: 'user',
    entityId: user.id,
    summary: `${user.name || user.id} (${user.registration_number || user.id})`
  });

  return { user: { ...user, is_active: isActive } };
}

// Departments statistics
router.get('/departments', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const users = await listRecords('users');
    const grouped = new Map();

    for (const user of users) {
      if (!user.department) continue;
      if (!grouped.has(user.department)) {
        grouped.set(user.department, {
          code: user.department,
          name: user.department,
          hod: null,
          total_students: 0,
          total_teachers: 0,
          active_courses: 0
        });
      }

      const item = grouped.get(user.department);
      if (user.role === 'student') item.total_students += 1;
      if (user.role === 'teacher') {
        item.total_teachers += 1;
        if (!item.hod) {
          item.hod = user.name || null;
        }
      }
    }

    res.json({
      success: true,
      data: Array.from(grouped.values()).sort((left, right) => left.name.localeCompare(right.name))
    });
  } catch (error) {
    next(error);
  }
});

// Dashboard statistics. Cached 60s under the analytics: key (after auth, so
// only admins ever see a cached body); attendance/marks writes invalidate the
// whole analytics: pattern, as on teacher stats. Other inputs can therefore
// be up to 60s stale.
const KNOWN_DEPARTMENTS = ['CSE', 'IT', 'ECE', 'EEE', 'MECH', 'CIVIL'];

router.get('/stats', authMiddleware, roleMiddleware('admin'), analyticsCacheMiddleware(60), async (req, res, next) => {
  try {
    // Server-side counts: no collection is downloaded for a number on a dashboard.
    const [
      totalStudents,
      totalTeachers,
      totalAdmins,
      totalFiles,
      totalAssignments,
      totalEvents,
      cancelledEvents,
      attendanceTotal,
      attendancePresent,
      announcementCount,
      totalUserCount,
      explicitNullDepartmentCount,
      ...knownDepartmentCounts
    ] = await Promise.all([
      countRecords('users', { filters: [{ field: 'role', value: 'student' }] }),
      countRecords('users', { filters: [{ field: 'role', value: 'teacher' }] }),
      countRecords('users', { filters: [{ field: 'role', value: 'admin' }] }),
      countRecords('files'),
      countRecords('assignments'),
      countRecords('events'),
      countRecords('events', { filters: [{ field: 'is_active', value: false }] }),
      countRecords('attendance'),
      countRecords('attendance', { filters: [{ field: 'status', op: 'in', value: ['present', 'late'] }] }),
      // A real count: the announcement list endpoint is capped at 25 rows.
      countRecords('announcements'),
      countRecords('users'),
      countRecords('users', { filters: [{ field: 'department', value: null }] }),
      ...KNOWN_DEPARTMENTS.map((department) => countRecords('users', { filters: [{ field: 'department', value: department }] }))
    ]);

    // Department is a free-form string (no enum is enforced when users are
    // created), so the known list cannot be trusted on its own. Only when
    // the known counts plus explicit-null departments account for every
    // user is the breakdown complete without listing users; otherwise
    // (custom department, or a record with no department field at all,
    // which `== null` does not match) fall back to counting from one listing.
    const departmentCounts = new Map();
    // Portal health over students only, counted in memory from the single
    // users pass this handler already needs (below) or one filtered students
    // pass on the canonical-counts path — countRecords cannot express the
    // cross-field predicate. Writers (soa-data buildFirestoreUpdate /
    // persistPortalDataForUser, portal.controller savePortalData) always
    // stamp portalConnected alongside portalData, and disconnect/demo stamp
    // it false while retaining portalData, so an explicit false wins over
    // stored data; a legacy record with portalData but no flag still counts
    // as connected (mobile-parity's connected is Boolean(portalConnected),
    // which agrees for every record those writers produce today).
    const computePortalHealth = (users) => {
      let students = 0;
      let connected = 0;
      let neverSynced = 0;
      for (const user of users) {
        if (user.role !== 'student') continue;
        students += 1;
        const portalData = user.portalData;
        const hasPortalData = portalData != null
          && !(typeof portalData === 'object' && Object.keys(portalData).length === 0);
        const isConnected = user.portalConnected === true
          || (hasPortalData && user.portalConnected !== false);
        if (isConnected) connected += 1;
        else if (!user.portal_last_synced) neverSynced += 1;
      }
      return { connected, notConnected: students - connected, neverSynced };
    };

    let portalHealth;
    const knownDepartmentTotal = knownDepartmentCounts.reduce((sum, count) => sum + count, 0);
    if (totalUserCount - knownDepartmentTotal - explicitNullDepartmentCount === 0) {
      KNOWN_DEPARTMENTS.forEach((department, index) => {
        if (knownDepartmentCounts[index] > 0) departmentCounts.set(department, knownDepartmentCounts[index]);
      });
      const students = await listRecords('users', { filters: [{ field: 'role', value: 'student' }] });
      portalHealth = computePortalHealth(students);
    } else {
      const users = await listRecords('users');
      for (const user of users) {
        if (user.department) departmentCounts.set(user.department, (departmentCounts.get(user.department) || 0) + 1);
      }
      portalHealth = computePortalHealth(users);
    }

    // Real figure, or null when nothing has been recorded yet (never an invented number).
    const avgAttendance = attendanceTotal > 0
      ? Number(((attendancePresent * 100) / attendanceTotal).toFixed(1))
      : null;

    const data = {
      total_departments: departmentCounts.size,
      total_students: totalStudents,
      total_teachers: totalTeachers,
      total_admins: totalAdmins,
      total_files: totalFiles,
      total_assignments: totalAssignments,
      total_events: Math.max(0, totalEvents - cancelledEvents),
      total_announcements: announcementCount
    };

    res.json({
      success: true,
      data: {
        ...data,
        totalDepartments: data.total_departments,
        totalUsers: data.total_students + data.total_teachers + data.total_admins,
        totalStudents: data.total_students,
        totalTeachers: data.total_teachers,
        totalAdmins: data.total_admins,
        totalFiles: data.total_files,
        totalAssignments: data.total_assignments,
        totalEvents: data.total_events,
        totalAnnouncements: data.total_announcements,
        avgAttendance,
        portalHealth,
        departments: Array.from(departmentCounts.entries())
          .map(([name, total]) => ({ name, total }))
          .sort((left, right) => left.name.localeCompare(right.name))
      }
    });
  } catch (error) {
    next(error);
  }
});

// User management: search, filter, paginate, export
router.get('/users', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const { role, department, status, q, format } = req.query;
    const pageNum = Math.max(1, Math.floor(toNumber(req.query.page, 1)));
    const limitNum = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(toNumber(req.query.limit, 50))));

    if (role && !ROLES.includes(String(role))) {
      return res.status(400).json({ success: false, message: `role must be one of ${ROLES.join(', ')}` });
    }
    if (status && !['active', 'inactive'].includes(String(status))) {
      return res.status(400).json({ success: false, message: 'status must be active or inactive' });
    }

    const filters = [];
    if (role) filters.push({ field: 'role', value: String(role) });
    if (department) filters.push({ field: 'department', value: String(department) });

    let users = await listRecords('users', {
      filters,
      orderBy: [{ field: 'created_at', direction: 'desc' }]
    });

    if (status === 'active') users = users.filter((user) => user.is_active !== false);
    if (status === 'inactive') users = users.filter((user) => user.is_active === false);

    const needle = typeof q === 'string' ? q.trim().toLowerCase() : '';
    if (needle) {
      users = users.filter((user) => [user.name, user.registration_number, user.email]
        .some((field) => String(field || '').toLowerCase().includes(needle)));
    }

    if (format === 'csv') {
      const columns = ['registration_number', 'name', 'email', 'role', 'department', 'year', 'section', 'phone_number', 'status', 'created_at'];
      const rows = users.map((user) => ({ ...publicUser(user), status: user.is_active === false ? 'inactive' : 'active' }));

      await recordAudit(req, {
        action: 'user_export',
        entityType: 'user',
        summary: `${rows.length} users exported`,
        metadata: { role: role || null, department: department || null, status: status || null, q: needle || null }
      });

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="users.csv"');
      return res.send(toSafeCsv(rows, columns));
    }

    const total = users.length;
    const offset = (pageNum - 1) * limitNum;

    res.json({
      success: true,
      data: users.slice(offset, offset + limitNum).map(publicUser),
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.max(1, Math.ceil(total / limitNum))
      }
    });
  } catch (error) {
    next(error);
  }
});

router.post('/users', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    if (!isFirebaseAdminReady) return res.status(503).json({ success: false, message: 'User creation requires database configuration' });

    const {
      name,
      registration_number,
      email,
      password,
      phone_number,
      department,
      year,
      section,
      role
    } = req.body || {};

    if (!name || !registration_number || !password || !role) {
      return res.status(400).json({ success: false, message: 'name, registration_number, password and role are required' });
    }

    if (!ROLES.includes(role)) {
      return res.status(400).json({ success: false, message: 'Role must be one of student, teacher, admin' });
    }

    if (!REGISTRATION_NUMBER_PATTERN.test(String(registration_number))) {
      return res.status(400).json({
        success: false,
        message: 'registration_number must be 3-40 letters, digits, hyphens or underscores'
      });
    }

    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      return res.status(400).json({ success: false, message: 'password must be 8-128 characters' });
    }

    if (email && !EMAIL_PATTERN.test(String(email))) {
      return res.status(400).json({ success: false, message: 'Invalid email format' });
    }

    const parsedYear = year === undefined || year === null || year === '' ? null : Number(year);
    if (parsedYear !== null && (!Number.isInteger(parsedYear) || parsedYear < 1 || parsedYear > 6)) {
      return res.status(400).json({ success: false, message: 'year must be a whole number between 1 and 6' });
    }

    if (phone_number && (typeof phone_number !== 'string' || !PHONE_NUMBER_PATTERN.test(phone_number))) {
      return res.status(400).json({ success: false, message: 'phone_number must be a string of up to 20 characters, starting with + or a digit' });
    }

    if (department && (typeof department !== 'string' || department.length > 100)) {
      return res.status(400).json({ success: false, message: 'department must be a string of 1-100 characters' });
    }

    if (section && (typeof section !== 'string' || section.length > 10)) {
      return res.status(400).json({ success: false, message: 'section must be a string of 1-10 characters' });
    }

    const normalizedEmail = normalizeEmail(email);
    if (normalizedEmail && await emailBelongsToAnotherUser(normalizedEmail)) {
      return res.status(409).json({ success: false, message: 'An account with this email already exists' });
    }

    const hashedPassword = await bcrypt.hash(password, 12);
    const payload = {
      name: String(name).trim(),
      registration_number: String(registration_number),
      email: normalizedEmail,
      password: hashedPassword,
      phone_number: phone_number || null,
      department: department || null,
      year: parsedYear,
      section: section || null,
      role,
      is_active: true,
      last_login: null
    };

    // `exclusive` makes "create if absent" atomic: two admins submitting the
    // same registration number cannot both succeed.
    try {
      await createRecord('users', payload, { id: String(registration_number), exclusive: true });
    } catch (createError) {
      if (createError?.code === 6 || /ALREADY_EXISTS/i.test(createError?.message || '')) {
        return res.status(409).json({ success: false, message: 'User already exists' });
      }
      throw createError;
    }

    if (normalizedEmail) {
      try {
        await auth.createUser({
          uid: String(registration_number),
          email: normalizedEmail,
          password
        });
      } catch (authError) {
        console.warn('Failed to create Firebase Auth user for admin-created account:', authError.message);
      }
    }

    await recordAudit(req, {
      action: 'user_create',
      entityType: 'user',
      entityId: registration_number,
      summary: `${payload.name} (${role})`,
      metadata: { role, department: payload.department }
    });

    res.status(201).json({
      success: true,
      message: 'User created successfully',
      data: { id: String(registration_number) }
    });
  } catch (error) {
    next(error);
  }
});

router.put('/users/:id/toggle-active', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const user = await findUserOr404(req, res);
    if (!user) return;

    const result = await applyActiveState(req, user, user.is_active === false);
    if (result.error) {
      return res.status(result.error.status).json({ success: false, message: result.error.message });
    }

    res.json({ success: true, message: 'User status updated', isActive: result.user.is_active });
  } catch (error) {
    next(error);
  }
});

router.patch('/users/:id/status', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const { isActive } = req.body || {};

    if (typeof isActive !== 'boolean') {
      return res.status(400).json({ success: false, message: 'isActive must be a boolean' });
    }

    const user = await findUserOr404(req, res);
    if (!user) return;

    const result = await applyActiveState(req, user, isActive);
    if (result.error) {
      return res.status(result.error.status).json({ success: false, message: result.error.message });
    }

    res.json({ success: true, isActive });
  } catch (error) {
    next(error);
  }
});

// Force a user to sign in again on every device
router.post('/users/:id/revoke-sessions', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const user = await findUserOr404(req, res);
    if (!user) return;

    const revokedAt = await revokeUserSessions(user.id);

    await recordAudit(req, {
      action: 'user_revoke_sessions',
      entityType: 'user',
      entityId: user.id,
      summary: `${user.name || user.id} signed out everywhere`
    });

    res.json({ success: true, message: 'All sessions for this user have been ended', data: { revokedAt } });
  } catch (error) {
    next(error);
  }
});

router.patch('/users/:id', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const { name, email, role, department } = req.body || {};
    const updates = {};

    if (name !== undefined) {
      if (!String(name).trim()) {
        return res.status(400).json({ success: false, message: 'Name cannot be empty' });
      }
      updates.name = String(name).trim();
    }

    if (email !== undefined) {
      if (!EMAIL_PATTERN.test(String(email))) {
        return res.status(400).json({ success: false, message: 'Invalid email format' });
      }
      updates.email = normalizeEmail(email);
    }

    if (role !== undefined) {
      if (!ROLES.includes(role)) {
        return res.status(400).json({ success: false, message: 'Role must be one of student, teacher, admin' });
      }
      updates.role = role;
    }

    if (department !== undefined) {
      if (department !== null && department !== '' && (typeof department !== 'string' || department.length < 1 || department.length > 100)) {
        return res.status(400).json({ success: false, message: 'department must be a string of 1-100 characters' });
      }
      updates.department = department || null;
    }

    const user = await findUserOr404(req, res);
    if (!user) return;

    if (updates.email && updates.email !== user.email && await emailBelongsToAnotherUser(updates.email, user.id)) {
      return res.status(409).json({ success: false, message: 'An account with this email already exists' });
    }

    if (updates.role && updates.role !== user.role && user.role === 'admin') {
      if (String(user.id) === String(req.user.id)) {
        return res.status(409).json({ success: false, message: 'You cannot remove your own administrator role' });
      }
      if (await isLastActiveAdmin(user)) {
        return res.status(409).json({ success: false, message: 'The last active administrator cannot be demoted' });
      }
    }

    if (Object.keys(updates).length > 0) {
      await updateRecord('users', user.id, updates);
      invalidateLiveUser(user.id);

      await recordAudit(req, {
        action: updates.role && updates.role !== user.role ? 'user_role_change' : 'user_update',
        entityType: 'user',
        entityId: user.id,
        summary: `${user.name || user.id}`,
        metadata: {
          before: Object.fromEntries(Object.keys(updates).map((key) => [key, user[key] ?? null])),
          after: updates
        }
      });
    }

    res.json({ success: true, data: publicUser({ ...user, ...updates }) });
  } catch (error) {
    next(error);
  }
});

// Approvals queue
router.get('/approvals', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const files = await listRecords('files', {
      filters: [{ field: 'approved', value: false }],
      orderBy: [{ field: 'created_at', direction: 'desc' }]
    });

    // Rejected files keep approved=false forever - exclude them from the queue
    const pending = files.filter((file) => file.status !== 'rejected').slice(0, 100);

    // Only the uploaders of the files on screen are looked up.
    const uploaderIds = Array.from(new Set(pending.map((file) => file.uploaded_by).filter(Boolean).map(String)));
    const userNameById = new Map();
    for (let index = 0; index < uploaderIds.length; index += IN_QUERY_CHUNK) {
      const found = await listRecords('users', {
        filters: [{ field: 'id', op: 'in', value: uploaderIds.slice(index, index + IN_QUERY_CHUNK) }]
      });
      found.forEach((user) => userNameById.set(user.id, user.name));
    }

    res.json({
      success: true,
      data: pending.map((file) => publicApprovalFile(file, userNameById.get(file.uploaded_by) || null))
    });
  } catch (error) {
    next(error);
  }
});

router.post('/approvals/:id/reject', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const file = await getRecord('files', req.params.id);

    if (!file) {
      return res.status(404).json({ success: false, message: 'File not found' });
    }

    // Idempotent reject: a double-click/retry on an already-rejected file
    // returns the original success shape without rewriting the record
    // (incl. rejection_reason/reviewed_by/reviewed_at) or re-running
    // audit/notify side effects. Opposite-state reversal (approved ->
    // rejected) is intentionally allowed; concurrent opposite clicks are
    // prevented client-side. Residual race: two truly concurrent
    // first-time calls can both pass this read before either writes.
    const currentStatus = file.status || (file.approved === true ? 'approved' : 'pending');
    if (currentStatus === 'rejected') {
      return res.json({ success: true });
    }

    const reason = (req.body && req.body.reason) || null;

    await updateRecord('files', req.params.id, {
      approved: false,
      status: 'rejected',
      rejection_reason: reason,
      reviewed_by: req.user.id,
      reviewed_at: new Date().toISOString()
    });

    await recordAudit(req, {
      action: 'file_reject',
      entityType: 'file',
      entityId: req.params.id,
      summary: file.original_name || req.params.id,
      metadata: { reason }
    });

    try {
      await notificationService.create({
        userId: file.uploaded_by,
        title: 'File Rejected',
        message: `Your file "${file.original_name}" was rejected by a moderator.${reason ? ` Reason: ${reason}` : ''}`,
        type: 'file',
        link: '/dashboard/files.html',
        metadata: { fileId: req.params.id, reason }
      });
    } catch (_) {
      void 0;
    }

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

// Activity logs: filter by who / what / when, with paging and CSV export
router.get('/activity-log', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const { action, user_id: userId, entity_type: entityType, from, to, format } = req.query;
    const pageNum = Math.max(1, Math.floor(toNumber(req.query.page, 1)));
    const limitNum = Math.min(1000, Math.max(1, Math.floor(toNumber(req.query.limit, 100))));

    const filters = [];
    if (action) filters.push({ field: 'action', value: String(action) });
    if (userId) filters.push({ field: 'user_id', value: String(userId) });
    if (entityType) filters.push({ field: 'entity_type', value: String(entityType) });

    // A bare date means that day in India Standard Time (the campus's clock); parsed
    // as UTC, the first 5.5 hours of each IST day fell into the previous day's log.
    const parseBound = (value) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value))
      ? Date.parse(`${value}T00:00:00+05:30`)
      : Date.parse(value));
    const fromTime = from ? parseBound(from) : null;
    const toTime = to ? parseBound(to) : null;
    if ((from && Number.isNaN(fromTime)) || (to && Number.isNaN(toTime))) {
      return res.status(400).json({ success: false, message: 'from and to must be valid dates' });
    }
    if (fromTime !== null) filters.push({ field: 'created_at', op: '>=', value: new Date(fromTime).toISOString() });
    // A bare date ("2025-11-03") as `to` should include that whole day.
    if (toTime !== null) {
      const inclusiveEnd = /^\d{4}-\d{2}-\d{2}$/.test(String(to)) ? toTime + 24 * 60 * 60 * 1000 - 1 : toTime;
      filters.push({ field: 'created_at', op: '<=', value: new Date(inclusiveEnd).toISOString() });
    }

    const orderBy = [{ field: 'created_at', direction: 'desc' }];
    const offset = (pageNum - 1) * limitNum;
    let total;
    let pageLogs;
    if (format === 'csv') {
      // Same first-MAX_PAGE_SIZE rows as slicing the full sorted list; the
      // service sorts before slicing (and pushes orderBy+limit when every
      // filter is equality) so only that window need be read.
      pageLogs = await listRecords('activity_log', { filters, orderBy, limit: MAX_PAGE_SIZE });
    } else if (fromTime !== null || toTime !== null || offset + limitNum > MAX_LIST_LIMIT) {
      // Date ranges are not pushable to Firestore, so a count+page split
      // would download the filtered set twice. Keep the single fetch.
      // (A window past the service limit cap takes the same path: total is
      // measured off the fetched set, so it can never disagree with it.)
      const logs = await listRecords('activity_log', { filters, orderBy });
      total = logs.length;
      pageLogs = logs.slice(offset, offset + limitNum);
    } else {
      // Every filter here is an equality filter: total is a server-side
      // count and the page is an orderBy+limit read, instead of downloading
      // every matching log to slice one page out of it. The window is
      // fetched as limit=offset+limit and sliced here (the forum/files
      // pattern) because listRecords only pushes orderBy+limit at offset 0;
      // passing `offset` would silently scan on every page past the first.
      // The count carries a created_at existence filter (`!= null`): a
      // pushed orderBy(created_at) never returns legacy rows missing the
      // field, so counting them would inflate the total with unreachable
      // rows and short last pages. The list fetch is unchanged — on the
      // in-memory fallback those rows still appear (sorted last); only the
      // pushed total is scoped to the rows the pushed fetch can reach.
      let windowLogs;
      [total, windowLogs] = await Promise.all([
        countRecords('activity_log', { filters: [...filters, { field: 'created_at', op: '!=', value: null }] }),
        listRecords('activity_log', { filters, orderBy, limit: offset + limitNum })
      ]);
      pageLogs = windowLogs.slice(offset, offset + limitNum);
    }

    // Names for the entries on screen only (older entries have no stored actor_name).
    const userIds = Array.from(new Set(pageLogs.map((log) => log.user_id).filter(Boolean).map(String)));
    const userNameById = new Map();
    for (let index = 0; index < userIds.length; index += IN_QUERY_CHUNK) {
      const found = await listRecords('users', {
        filters: [{ field: 'id', op: 'in', value: userIds.slice(index, index + IN_QUERY_CHUNK) }]
      });
      found.forEach((user) => userNameById.set(user.id, user.name));
    }

    const rows = pageLogs.map((log) => ({
      ...log,
      user_name: userNameById.get(String(log.user_id)) || log.actor_name || null
    }));

    if (format === 'csv') {
      const columns = ['created_at', 'user_name', 'actor_role', 'action', 'entity_type', 'entity_id', 'summary', 'ip'];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="activity-log.csv"');
      return res.send(toSafeCsv(rows, columns));
    }

    res.json({
      success: true,
      data: rows,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.max(1, Math.ceil(total / limitNum))
      }
    });
  } catch (error) {
    next(error);
  }
});

router.get('/announcements', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const data = await parityService.getAnnouncements();
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

const ANNOUNCEMENT_PRIORITIES = ['urgent', 'normal', 'info'];
const ANNOUNCEMENT_AUDIENCES = ['all', 'students', 'teachers', 'department'];
const ANNOUNCEMENT_STATUSES = ['active', 'scheduled', 'archived'];

// Scheduling dates arrive as date-only strings ('2026-08-01') from the admin
// page or null when unset. Anything else must still parse as a date.
function parseAnnouncementDate(value) {
  if (value === null || value === undefined || value === '') return { date: null };
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value.trim()))) return { error: true };
  return { date: value.trim() };
}

router.post('/announcements', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    // Mirrors the PUT validation below (same messages / 400 shape): POST used
    // to persist the payload unchecked, so blank titles and bogus enums went
    // straight to storage.
    const { title, content } = req.body || {};

    if (!title || !String(title).trim()) {
      return res.status(400).json({ success: false, message: 'title is required' });
    }

    if (!content || !String(content).trim()) {
      return res.status(400).json({ success: false, message: 'content is required' });
    }

    const priority = req.body.priority || 'normal';
    if (!ANNOUNCEMENT_PRIORITIES.includes(priority)) {
      return res.status(400).json({ success: false, message: 'Priority must be one of urgent, normal, info' });
    }

    const targetAudience = req.body.target_audience || 'all';
    if (!ANNOUNCEMENT_AUDIENCES.includes(targetAudience)) {
      return res.status(400).json({ success: false, message: 'Target audience must be one of all, students, teachers, department' });
    }

    const status = req.body.status || 'active';
    if (!ANNOUNCEMENT_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: 'Status must be one of active, scheduled, archived' });
    }

    const parsedStart = parseAnnouncementDate(req.body.start_date);
    if (parsedStart.error) {
      return res.status(400).json({ success: false, message: 'start_date must be a valid date' });
    }

    const parsedEnd = parseAnnouncementDate(req.body.end_date);
    if (parsedEnd.error) {
      return res.status(400).json({ success: false, message: 'end_date must be a valid date' });
    }

    if (parsedStart.date && parsedEnd.date && Date.parse(parsedEnd.date) < Date.parse(parsedStart.date)) {
      return res.status(400).json({ success: false, message: 'end_date must be on or after start_date' });
    }

    const data = await parityService.createAnnouncement(req.body, req.user);

    await recordAudit(req, {
      action: 'announcement_create',
      entityType: 'announcement',
      entityId: data.id,
      summary: data.title
    });

    try {
      const io = req.app.get('io');
      if (io) {
        io.to('role:student').to('role:teacher').emit('announcement:new', {
          id: data.id,
          title: data.title,
          message: data.content,
          createdAt: data.created_at
        });
      }
    } catch (_) {
      void 0;
    }

    res.status(201).json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

router.put('/announcements/:id', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const announcement = await getRecord('announcements', req.params.id);

    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    const { title, content } = req.body;

    if (!title || !String(title).trim()) {
      return res.status(400).json({ success: false, message: 'title is required' });
    }

    if (!content || !String(content).trim()) {
      return res.status(400).json({ success: false, message: 'content is required' });
    }

    const priority = req.body.priority || 'normal';
    if (!['urgent', 'normal', 'info'].includes(priority)) {
      return res.status(400).json({ success: false, message: 'Priority must be one of urgent, normal, info' });
    }

    const targetAudience = req.body.target_audience || 'all';
    if (!ANNOUNCEMENT_AUDIENCES.includes(targetAudience)) {
      return res.status(400).json({ success: false, message: 'Target audience must be one of all, students, teachers, department' });
    }

    if (req.body.status && !ANNOUNCEMENT_STATUSES.includes(req.body.status)) {
      return res.status(400).json({ success: false, message: 'Status must be one of active, scheduled, archived' });
    }

    // Dates were dropped on update before: only a key actually present in the
    // body replaces the stored value, so partial updates keep the schedule.
    const hasStartDate = Object.prototype.hasOwnProperty.call(req.body, 'start_date');
    const hasEndDate = Object.prototype.hasOwnProperty.call(req.body, 'end_date');
    const parsedStart = hasStartDate ? parseAnnouncementDate(req.body.start_date) : { date: announcement.start_date || null };
    const parsedEnd = hasEndDate
      ? parseAnnouncementDate(req.body.end_date)
      : { date: announcement.end_date || announcement.expires_at || null };

    if (parsedStart.error) {
      return res.status(400).json({ success: false, message: 'start_date must be a valid date' });
    }

    if (parsedEnd.error) {
      return res.status(400).json({ success: false, message: 'end_date must be a valid date' });
    }

    const startDate = parsedStart.date;
    const endDate = parsedEnd.date;

    if (startDate && endDate
      && Number.isFinite(Date.parse(startDate)) && Number.isFinite(Date.parse(endDate))
      && Date.parse(endDate) < Date.parse(startDate)) {
      return res.status(400).json({ success: false, message: 'end_date must be on or after start_date' });
    }

    let status = req.body.status
      || (ANNOUNCEMENT_STATUSES.includes(announcement.status) ? announcement.status : 'active');
    // A future start reads as 'scheduled' (the admin status filter value)
    // unless the announcement was explicitly archived; a 'scheduled' with no
    // future start (passed or cleared) falls back to 'active'.
    if (status !== 'archived') {
      const startMs = startDate ? Date.parse(startDate) : NaN;
      if (Number.isFinite(startMs) && startMs > Date.now()) status = 'scheduled';
      else if (status === 'scheduled') status = 'active';
    }

    const updates = {
      title: String(title).trim(),
      content: String(content).trim(),
      priority,
      target_audience: targetAudience,
      target_department: req.body.department || null,
      department: req.body.department || null,
      is_pinned: Boolean(req.body.pinned),
      pinned: Boolean(req.body.pinned),
      status,
      start_date: startDate,
      end_date: endDate,
      expires_at: endDate,
      updated_at: new Date().toISOString()
    };

    await updateRecord('announcements', req.params.id, updates);

    await recordAudit(req, {
      action: 'announcement_update',
      entityType: 'announcement',
      entityId: req.params.id,
      summary: updates.title
    });

    res.json({ success: true, data: { ...announcement, ...updates } });
  } catch (error) {
    next(error);
  }
});

router.delete('/announcements/:id', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const announcement = await getRecord('announcements', req.params.id);

    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    await deleteRecord('announcements', req.params.id);

    await recordAudit(req, {
      action: 'announcement_delete',
      entityType: 'announcement',
      entityId: req.params.id,
      summary: announcement.title
    });

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

router.get('/settings', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const data = await parityService.getSettings();
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

router.put('/settings', authMiddleware, roleMiddleware('admin'), async (req, res, next) => {
  try {
    const data = await parityService.updateSettings(req.body);

    await recordAudit(req, {
      action: 'settings_update',
      entityType: 'settings',
      summary: 'Platform settings changed',
      metadata: { fields: Object.keys(req.body || {}) }
    });

    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
