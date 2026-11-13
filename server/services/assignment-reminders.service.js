/**
 * Assignment deadline reminders.
 *
 * Students who have not submitted get one in-app notification when an
 * assignment's deadline is inside the reminder window (default 24 hours).
 * Each assignment is reminded exactly once: `reminder_sent_at` is written on
 * the assignment after the notifications go out, so the job is idempotent and
 * safe to run from an interval timer, an external cron, or both.
 */

const { db, isFirebaseAdminReady } = require('../database/firebase');
const { listRecords, updateRecord } = require('./firebase-data.service');
const notificationService = require('./notification.service');

// A claim older than this is assumed to belong to a run that crashed mid-way.
const CLAIM_TTL_MS = 10 * 60 * 1000;

/**
 * Atomically take the right to remind for one assignment. The timer, the admin
 * "run now" button and an external cron (or two server instances) can all start
 * a run at once; without a claim each would see `reminder_sent_at` unset and
 * every student would be notified once per runner.
 */
async function claimAssignment(assignmentId, now) {
  if (!isFirebaseAdminReady) return true;

  const ref = db.collection('assignments').doc(String(assignmentId));
  return db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    const current = snapshot.exists ? snapshot.data() : null;
    if (!current || current.reminder_sent_at) return false;

    const claimedAt = Date.parse(current.reminder_claimed_at || '');
    if (Number.isFinite(claimedAt) && now - claimedAt < CLAIM_TTL_MS) return false;

    tx.update(ref, { reminder_claimed_at: new Date(now).toISOString() });
    return true;
  });
}

const DEFAULT_WINDOW_HOURS = 24;
const IN_QUERY_CHUNK = 30;

function yearVariants(year) {
  const numeric = Number(year);
  if (!Number.isFinite(numeric)) return [year];
  // Legacy rows may hold the year as text.
  return [numeric, String(numeric)];
}

/**
 * Students in the assignment's class (department + year).
 */
async function loadClassStudents(assignment) {
  if (!assignment.department || assignment.year === undefined || assignment.year === null) return [];

  return listRecords('users', {
    filters: [
      { field: 'role', value: 'student' },
      { field: 'department', value: assignment.department },
      { field: 'year', op: 'in', value: yearVariants(assignment.year) }
    ]
  });
}

async function loadSubmitterIds(assignmentId) {
  const submissions = await listRecords('assignment_submissions', {
    filters: [{ field: 'assignment_id', value: assignmentId }]
  });
  return new Set(submissions.map((submission) => String(submission.student_id)));
}

/**
 * Pure: which assignments are inside the reminder window and not yet reminded?
 */
function selectDueSoon(assignments, { now = Date.now(), windowHours = DEFAULT_WINDOW_HOURS } = {}) {
  const horizon = now + windowHours * 60 * 60 * 1000;

  return assignments.filter((assignment) => {
    if (assignment.is_active === false || assignment.reminder_sent_at) return false;
    const deadline = Date.parse(assignment.deadline || '');
    return Number.isFinite(deadline) && deadline > now && deadline <= horizon;
  });
}

/**
 * Send due-soon reminders. Returns a summary; individual notification failures
 * are logged and do not abort the run.
 */
async function runDueSoonReminders(options = {}) {
  const windowHours = options.windowHours || DEFAULT_WINDOW_HOURS;
  const now = options.now || Date.now();

  const active = await listRecords('assignments', {
    filters: [{ field: 'is_active', value: true }]
  });
  const due = selectDueSoon(active, { now, windowHours });

  const summary = { assignments: due.length, notified: 0, skipped: 0 };
  let failed = 0;

  for (const assignment of due) {
    let claimed = false;
    try {
      claimed = await claimAssignment(assignment.id, now);
      if (!claimed) {
        // Another runner owns (or already finished) this assignment.
        summary.assignments -= 1;
        continue;
      }

      const [students, submitted] = await Promise.all([
        loadClassStudents(assignment),
        loadSubmitterIds(assignment.id)
      ]);

      const pending = students.filter((student) => !submitted.has(String(student.id)));
      const hoursLeft = Math.max(1, Math.round((Date.parse(assignment.deadline) - now) / (60 * 60 * 1000)));

      let delivered = 0;
      let allDelivered = true;
      for (let index = 0; index < pending.length; index += IN_QUERY_CHUNK) {
        const chunk = pending.slice(index, index + IN_QUERY_CHUNK);
        // createBulk reports failure in its result; it never throws.
        const outcome = await notificationService.createBulk(chunk.map((student) => student.id), {
          title: 'Assignment due soon',
          message: `"${assignment.title || 'Assignment'}" is due in about ${hoursLeft} hour${hoursLeft === 1 ? '' : 's'}.`,
          type: 'assignment',
          link: '/dashboard/student-assignments.html',
          metadata: { assignmentId: assignment.id, deadline: assignment.deadline, reminder: true }
        });
        delivered += outcome && Number.isFinite(outcome.count) ? outcome.count : 0;
        if (!outcome || !outcome.success) allDelivered = false;
      }

      summary.notified += delivered;
      summary.skipped += students.length - pending.length;

      if (!allDelivered) {
        // Some notifications were not stored. Leave the assignment unmarked so the
        // next run retries instead of telling nobody and never trying again.
        failed += 1;
        await updateRecord('assignments', assignment.id, { reminder_claimed_at: null });
        continue;
      }

      // Mark after sending: a crash in between means a repeat reminder, which
      // is preferable to a student silently never being told.
      await updateRecord('assignments', assignment.id, {
        reminder_sent_at: new Date(now).toISOString(),
        reminder_claimed_at: null
      });
    } catch (error) {
      failed += 1;
      console.error(`Reminder run failed for assignment ${assignment.id}:`, error.message);
      if (claimed) {
        await updateRecord('assignments', assignment.id, { reminder_claimed_at: null }).catch(() => {});
      }
    }
  }

  if (failed > 0) summary.failed = failed;
  return summary;
}

/**
 * Start the in-process timer (non-serverless deployments). Returns a stop
 * function. A zero/invalid interval disables the timer.
 */
function startReminderScheduler() {
  const minutes = Number(process.env.ASSIGNMENT_REMINDER_INTERVAL_MINUTES);
  const intervalMinutes = Number.isFinite(minutes) ? minutes : 30;
  if (intervalMinutes <= 0) return () => {};

  const timer = setInterval(() => {
    runDueSoonReminders().catch((error) => {
      console.error('Scheduled assignment reminders failed:', error.message);
    });
  }, intervalMinutes * 60 * 1000);

  // Never keep the process alive just for this timer.
  if (typeof timer.unref === 'function') timer.unref();

  return () => clearInterval(timer);
}

module.exports = {
  DEFAULT_WINDOW_HOURS,
  selectDueSoon,
  loadClassStudents,
  yearVariants,
  runDueSoonReminders,
  startReminderScheduler
};
