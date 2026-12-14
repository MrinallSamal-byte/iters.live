const express = require('express');
const { istDateTimeToMs } = require('../utils/date.util');
const router = express.Router();
const crypto = require('crypto');
const { authMiddleware } = require('../middleware/auth');
const { isFirebaseAdminReady } = require('../database/firebase');
const { getRecord, listRecords } = require('../services/firebase-data.service');
const { getPortalSnapshotForUser } = require('../services/soa-data.service');
const {
  createFeedToken,
  resolveFeedUser,
  currentFeedVersion,
  rotateFeedVersion
} = require('../services/calendar-feed.service');

const WEEKDAY_OFFSETS = {
  monday: 0,
  tuesday: 1,
  wednesday: 2,
  thursday: 3,
  friday: 4,
  saturday: 5,
  sunday: 6
};

const PERIOD_STARTS = ['09:00', '10:00', '11:00', '14:00', '15:00'];
const PERIOD_DURATION_MINUTES = 60;
const RRULE_COUNT = 16;

function parseClockTime(value) {
  const match = /^(\d{1,2}):(\d{2})/.exec(String(value || ''));
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return { hours, minutes };
}

function resolveClassTimes(row, periodIndex) {
  const start = parseClockTime(row.start_time);
  const end = parseClockTime(row.end_time);
  if (start) {
    const endMinutes = end
      ? end.hours * 60 + end.minutes
      : start.hours * 60 + start.minutes + PERIOD_DURATION_MINUTES;
    return { startMinutes: start.hours * 60 + start.minutes, endMinutes };
  }

  const fallbackStart = PERIOD_STARTS[periodIndex % PERIOD_STARTS.length];
  const [hours, minutes] = fallbackStart.split(':').map(Number);
  return {
    startMinutes: hours * 60 + minutes,
    endMinutes: hours * 60 + minutes + PERIOD_DURATION_MINUTES
  };
}

function weekdayOffset(dayName) {
  return WEEKDAY_OFFSETS[String(dayName || '').trim().toLowerCase()] ?? null;
}

function currentWeekMonday() {
  const now = new Date();
  const offset = now.getDay() === 0 ? -6 : 1 - now.getDay();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  return monday;
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatLocal(minutesFromMidnight, dayOffsetFromMonday) {
  const base = currentWeekMonday();
  base.setDate(base.getDate() + dayOffsetFromMonday);
  base.setMinutes(base.getMinutes() + minutesFromMidnight);
  return `${base.getFullYear()}${pad(base.getMonth() + 1)}${pad(base.getDate())}T${pad(base.getHours())}${pad(base.getMinutes())}00`;
}

function formatUtc(date) {
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

function escapeText(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function foldLine(line) {
  const MAX_OCTETS = 75;
  if (Buffer.byteLength(line, 'utf8') <= MAX_OCTETS) return line;

  const parts = [];
  let current = '';
  let currentOctets = 0;
  let limit = MAX_OCTETS; // continuation lines start with a space, which counts too

  for (const character of line) {
    const size = Buffer.byteLength(character, 'utf8');
    if (currentOctets + size > limit) {
      parts.push(current);
      current = '';
      currentOctets = 0;
      limit = MAX_OCTETS - 1;
    }
    current += character;
    currentOctets += size;
  }
  if (current) parts.push(current);

  return parts.map((part, index) => (index === 0 ? part : ` ${part}`)).join('\r\n');
}

function stableUid(seed) {
  return `${crypto.createHash('md5').update(seed).digest('hex')}@iterasn-hub`;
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
 * ownerId/ownerDoc identify the data subject whose snapshot may be read.
 * For this feed the owner is the specific user the request authenticated
 * as: either the Bearer session user (authMiddleware) or, for
 * `?token=` subscriptions, the user resolveFeedUser resolves the signed
 * feed token to server-side (verified JWT `sub`, live record fields,
 * feed-version/active checks in feedAuth). That owner is `user.id` —
 * never `user.registration_number` from token claims, the token's
 * embedded `u` snapshot, or the stored top-level field.
 *
 * ownerDoc is deliberately not passed `user`: resolveFeedUser returns a
 * stripped object (id/role/department/year/section/registration_number)
 * with no portal marker fields, and the demo-mode fallback returns the
 * signed claims. Either would suppress / misstate the marker. The
 * helper therefore re-reads the owner's users doc fresh via
 * getRecord('users', ownerId). The lookup is keyed by that verified
 * owner doc id plus ONLY the owner's server-written portal marker, and
 * the returned snapshot is post-validated because the SQL tier matches
 * `user_id = $1 OR registration_number = $1` for the same key. Accepted:
 * a Firestore hit on the owner's own doc, or any tier whose registration
 * numbers include the owner's verified portal marker. Otherwise null
 * (callers fall back to the empty result, as for a missing snapshot) —
 * feed auth itself is untouched: collection timetable/assignments/events
 * still render exactly as before.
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

async function loadTimetable(user) {
  if (user.role === 'student') {
    let timetable = await listRecords('timetable', {
      filters: [
        { field: 'department', value: user.department },
        { field: 'year', value: user.year },
        { field: 'section', value: user.section }
      ]
    });

    if (timetable.length === 0) {
      // Owner = the feed-authenticated user (session id, or the id the
      // signed feed token resolved to server-side); never the claimed
      // registration_number carried on `user`. See getOwnedPortalSnapshot.
      const snapshot = await getOwnedPortalSnapshot({ ownerId: user.id });
      timetable = snapshot?.normalizedData?.timetable || [];
    }

    return timetable;
  }

  if (user.role === 'teacher') {
    return listRecords('timetable', {
      filters: [{ field: 'teacher_id', value: user.id }]
    });
  }

  return [];
}

async function loadAssignments(user) {
  // Students: their class (department + year); a student missing either on
  // record gets no assignment deadlines (a null-department filter would
  // otherwise match orphan rows). Teachers: only assignments they created
  // (the same ownership scope as /assignments/mine and teacher submissions)
  // — never the whole institution. Admins: everything.
  let filters;
  if (user.role === 'student') {
    if (!user.department || user.year === undefined || user.year === null || user.year === '') {
      return [];
    }
    filters = [
      { field: 'department', value: user.department },
      { field: 'year', value: user.year }
    ];
  } else if (user.role === 'teacher') {
    filters = [{ field: 'created_by', value: String(user.id) }];
  } else {
    filters = [];
  }
  const assignments = await listRecords('assignments', { filters });
  return assignments.filter((assignment) => assignment.is_active !== false);
}

async function loadEvents() {
  const events = await listRecords('events');
  return events.filter((event) => event.is_active !== false);
}

function buildTimetableEvents(timetableRows, stampUtc) {
  const lines = [];
  const rowsByDay = new Map();

  for (const row of timetableRows || []) {
    const offset = weekdayOffset(row.day_of_week || row.day);
    if (offset === null) continue;
    if (!rowsByDay.has(offset)) {
      rowsByDay.set(offset, []);
    }
    rowsByDay.get(offset).push(row);
  }

  for (const [dayOffset, rows] of Array.from(rowsByDay.entries()).sort(([a], [b]) => a - b)) {
    let periodIndex = 0;
    for (const row of rows) {
      const times = resolveClassTimes(row, periodIndex);
      periodIndex += 1;
      lines.push(
        'BEGIN:VEVENT',
        foldLine(`UID:${stableUid(`timetable:${row.id || `${row.subject}-${dayOffset}-${times.startMinutes}`}`)}`),
        `DTSTAMP:${stampUtc}`,
        `DTSTART:${formatLocal(times.startMinutes, dayOffset)}`,
        `DTEND:${formatLocal(times.endMinutes, dayOffset)}`,
        'RRULE:FREQ=WEEKLY;COUNT=16',
        foldLine(`SUMMARY:${escapeText(row.subject || 'Class')}`),
        foldLine(`LOCATION:${escapeText(row.room || row.room_number || '')}`),
        foldLine(`DESCRIPTION:${escapeText(row.teacher_name || row.teacher || row.faculty || '')}`),
        'END:VEVENT'
      );
    }
  }

  return lines;
}

function buildSingleEvent(uidSeed, summary, dueAtIso, location) {
  const dueAt = new Date(dueAtIso);
  const endAt = new Date(dueAt.getTime() + 30 * 60 * 1000);
  return [
    'BEGIN:VEVENT',
    foldLine(`UID:${stableUid(uidSeed)}`),
    `DTSTAMP:${formatUtc(new Date())}`,
    `DTSTART:${formatUtc(dueAt)}`,
    `DTEND:${formatUtc(endAt)}`,
    foldLine(`SUMMARY:${escapeText(summary)}`),
    foldLine(`LOCATION:${escapeText(location || '')}`),
    'END:VEVENT'
  ];
}

/**
 * The feed accepts either a normal Bearer session or a subscription token in
 * `?token=` (what calendar apps need, since they cannot send headers).
 */
async function feedAuth(req, res, next) {
  if (typeof req.query.token !== 'string' || !req.query.token) {
    return authMiddleware(req, res, next);
  }

  try {
    const user = await resolveFeedUser(req.query.token);
    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'This calendar link is invalid or has been reset. Generate a new one from your timetable page.'
      });
    }
    req.user = user;
    return next();
  } catch (error) {
    return next(error);
  }
}

function subscriptionUrls(req, token) {
  const base = (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
  const url = `${base}/api/calendar.ics?token=${encodeURIComponent(token)}`;
  return { url, webcalUrl: url.replace(/^https?:/i, 'webcal:') };
}

// Get (or re-display) this account's subscription link
router.post('/subscription', authMiddleware, async (req, res, next) => {
  try {
    const version = await currentFeedVersion(req.user.id);
    const token = createFeedToken(req.user, version);
    res.json({ success: true, data: { ...subscriptionUrls(req, token), version } });
  } catch (error) {
    next(error);
  }
});

// Invalidate every link handed out so far and issue a fresh one
router.post('/subscription/reset', authMiddleware, async (req, res, next) => {
  try {
    if (!isFirebaseAdminReady) return res.status(503).json({ success: false, message: 'Resetting your calendar link requires database configuration' });
    const version = await rotateFeedVersion(req.user.id);
    const token = createFeedToken(req.user, version);
    res.json({
      success: true,
      message: 'Old calendar links no longer work. Re-subscribe using the new link.',
      data: { ...subscriptionUrls(req, token), version }
    });
  } catch (error) {
    next(error);
  }
});

router.get('/', feedAuth, async (req, res, next) => {
  try {
    const stampUtc = formatUtc(new Date());
    const eventLines = [];

    try {
      const timetableRows = await loadTimetable(req.user);
      eventLines.push(...buildTimetableEvents(timetableRows, stampUtc));
    } catch (_) {
      void 0;
    }

    try {
      const assignments = await loadAssignments(req.user);
      for (const assignment of assignments) {
        const timestamp = Date.parse(assignment.deadline || '');
        if (Number.isNaN(timestamp)) continue;
        eventLines.push(...buildSingleEvent(
          `assignment:${assignment.id}`,
          `Due: ${assignment.title || 'Assignment'}`,
          new Date(timestamp).toISOString(),
          ''
        ));
      }
    } catch (_) {
      void 0;
    }

    try {
      const events = await loadEvents();
      for (const event of events) {
        const timestamp = istDateTimeToMs(event.event_date, event.event_time);
        if (timestamp === null) continue;
        eventLines.push(...buildSingleEvent(
          `event:${event.id}`,
          event.title || 'Event',
          new Date(timestamp).toISOString(),
          event.location
        ));
      }
    } catch (_) {
      void 0;
    }

    const calendarLines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//ITERasn hub//Timetable//EN',
      'CALSCALE:GREGORIAN',
      ...eventLines,
      'END:VCALENDAR'
    ];

    res.set('Content-Type', 'text/calendar; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="iterasn-timetable.ics"');
    // Per-user content: never let a shared cache serve it to someone else.
    res.set('Cache-Control', 'private, max-age=900');
    res.send(`${calendarLines.join('\r\n')}\r\n`);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
