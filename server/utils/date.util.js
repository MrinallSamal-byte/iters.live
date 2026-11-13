/**
 * Calendar-date helpers for records keyed by day (attendance, exam dates).
 *
 * Dates are stored as plain "YYYY-MM-DD" strings so the same day always
 * compares equal regardless of the time component or time zone the client
 * happened to send.
 */

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})/;

// India (UTC+5:30) is ahead of UTC by up to 14h in the widest case we serve;
// "today" for the user may already be "tomorrow" in UTC.
const FUTURE_TOLERANCE_HOURS = 14;

function isRealCalendarDate(year, month, day) {
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year
    && probe.getUTCMonth() === month - 1
    && probe.getUTCDate() === day;
}

/**
 * @returns {string|null} "YYYY-MM-DD", or null when the value is not a real date
 */
function normalizeDateOnly(value) {
  if (value === undefined || value === null || value === '') return null;

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }

  const text = String(value).trim();
  const match = DATE_ONLY_PATTERN.exec(text);
  if (match) {
    const [, year, month, day] = match;
    return isRealCalendarDate(Number(year), Number(month), Number(day))
      ? `${year}-${month}-${day}`
      : null;
  }

  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString().slice(0, 10);
}

/**
 * True when the calendar day has not started anywhere on earth yet
 * (tolerates the user being ahead of UTC).
 */
function isFutureDateOnly(dateOnly, toleranceHours = FUTURE_TOLERANCE_HOURS) {
  const startOfDay = Date.parse(`${dateOnly}T00:00:00.000Z`);
  if (Number.isNaN(startOfDay)) return false;
  return startOfDay > Date.now() + toleranceHours * 60 * 60 * 1000;
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Today's calendar date (YYYY-MM-DD) in India Standard Time, optionally shifted by
 * whole days. The campus runs on IST but servers run on UTC, where
 * `new Date().toISOString()` still reports yesterday between 00:00 and 05:30 IST.
 */
function todayInIst(offsetDays = 0, now = Date.now()) {
  return new Date(now + IST_OFFSET_MS + offsetDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * Epoch milliseconds for an event's date (YYYY-MM-DD) and optional time (H:MM or
 * HH:MM), read as India Standard Time - the clock the campus enters them in. A
 * zone-less `Date.parse('2025-06-10T10:00:00')` is read in the *server's* zone, so
 * on a UTC host a 10:00 event showed up at 15:30 IST. A value that already
 * carries a time component (a full ISO timestamp) is trusted as it is.
 * Returns null when nothing parseable was given.
 */
function istDateTimeToMs(dateValue, timeValue) {
  if (dateValue === undefined || dateValue === null || dateValue === '') return null;

  const dateText = String(dateValue);
  const parseOrNull = (text) => {
    const parsed = Date.parse(text);
    return Number.isNaN(parsed) ? null : parsed;
  };

  if (/T\d{2}:\d{2}/.test(dateText)) return parseOrNull(dateText);

  const dateOnly = /^\d{4}-\d{2}-\d{2}/.test(dateText) ? dateText.slice(0, 10) : null;
  if (!dateOnly) return parseOrNull(dateText);

  const time = /^(\d{1,2}):(\d{2})/.exec(String(timeValue || ''));
  const hours = time ? time[1].padStart(2, '0') : '00';
  const minutes = time ? time[2] : '00';
  return parseOrNull(`${dateOnly}T${hours}:${minutes}:00+05:30`);
}

const WEEKDAY_ORDER = {
  Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6, Sunday: 7
};

/** Monday-first rank of a weekday name; unknown names sort last. */
function weekdayRank(day) {
  return WEEKDAY_ORDER[day] || 8;
}

/** Timetable rows ordered Monday..Sunday, then by start time. */
function sortTimetable(records = []) {
  return [...records].sort((left, right) => {
    const dayDiff = weekdayRank(left.day_of_week) - weekdayRank(right.day_of_week);
    if (dayDiff !== 0) return dayDiff;
    return String(left.start_time || '').localeCompare(String(right.start_time || ''));
  });
}

/** A class the student attended: a late arrival still counts (as on the web). */
function isAttendedStatus(status) {
  return status === 'present' || status === 'late';
}

module.exports = {
  istDateTimeToMs,
  todayInIst,
  weekdayRank,
  sortTimetable,
  isAttendedStatus,
  normalizeDateOnly,
  isFutureDateOnly,
  FUTURE_TOLERANCE_HOURS
};
