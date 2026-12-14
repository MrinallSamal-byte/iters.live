(function () {
  'use strict';

  /**
   * ExamPlanner — pure, deterministic exam-countdown helpers.
   * No network, no AI. Exams are user-entered [{ subject, date }] with
   * date as a YYYY-MM-DD calendar date (IST campus clock), stored
   * client-side only under STORAGE_KEY (cap MAX_EXAMS, deduped by
   * subject+date). Storage access is guarded: load returns [] and
   * save returns null when storage is unavailable/quota/private mode.
   * Calendar math is IST-day based (mirrors student-events.js
   * dateOnlyOf/todayInIst + the dashboard's Intl Asia/Kolkata pattern):
   * a date-only string is never parsed through `new Date(str)` (UTC
   * midnight shifts the day), and "today" is the IST calendar day.
   */

  var STORAGE_KEY = 'iter_exam_dates';
  var MAX_EXAMS = 20;
  var DAY_MS = 24 * 60 * 60 * 1000;

  function parseDateOnly(value) {
    if (typeof value !== 'string') return null;
    var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (!match) return null;
    var year = Number(match[1]);
    var month = Number(match[2]);
    var day = Number(match[3]);
    var probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year
      || probe.getUTCMonth() !== month - 1
      || probe.getUTCDate() !== day) {
      return null;
    }
    return { year: year, month: month, day: day, text: match[1] + '-' + match[2] + '-' + match[3] };
  }

  function isValidDateString(value) {
    return parseDateOnly(value) !== null;
  }

  function utcMidnight(parts) {
    return Date.UTC(parts.year, parts.month - 1, parts.day);
  }

  // IST calendar day (YYYY-MM-DD) for `now` (Date | ms | date string).
  // Returns null for an invalid reference instant.
  function istTodayText(now) {
    var instant;
    if (now === undefined || now === null) instant = new Date();
    else if (now instanceof Date) instant = now;
    else if (typeof now === 'number' || typeof now === 'string') instant = new Date(now);
    else return null;
    if (Number.isNaN(instant.getTime())) return null;
    try {
      var formatted = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
      }).format(instant);
      if (isValidDateString(formatted)) return formatted;
    } catch (_) { /* fall through to the fixed-offset pattern */ }
    return new Date(instant.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }

  /** Integer IST calendar days from `now`'s IST day to dateStr, or null. */
  function daysUntil(dateStr, now) {
    var target = parseDateOnly(dateStr);
    if (!target) return null;
    var todayText = istTodayText(now);
    if (!todayText) return null;
    var today = parseDateOnly(todayText);
    return Math.round((utcMidnight(target) - utcMidnight(today)) / DAY_MS);
  }

  /**
   * 'past' | 'today' | 'tomorrow' | 'this-week' (2..7d) | 'later' (>7d).
   * Accepts a day count (number) or a date string (+ optional now).
   * Invalid input yields null.
   */
  function classify(value, now) {
    var days = null;
    if (typeof value === 'number' && Number.isFinite(value)) days = Math.trunc(value);
    else if (typeof value === 'string') days = daysUntil(value, now);
    else if (value && typeof value === 'object' && !Array.isArray(value)) days = daysUntil(value.date, now);
    if (days === null) return null;
    if (days < 0) return 'past';
    if (days === 0) return 'today';
    if (days === 1) return 'tomorrow';
    if (days <= 7) return 'this-week';
    return 'later';
  }

  function cleanSubject(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    return String(value).replace(/\s+/g, ' ').trim();
  }

  /**
   * Valid, de-duplicated (subject case-insensitive + date, first copy
   * wins) copies capped at MAX_EXAMS. Input is never mutated.
   */
  function normalizeExams(exams) {
    if (!Array.isArray(exams)) return [];
    var seen = new Set();
    var out = [];
    for (var i = 0; i < exams.length && out.length < MAX_EXAMS; i += 1) {
      var raw = exams[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      var subject = cleanSubject(raw.subject);
      var parsed = parseDateOnly(raw.date);
      if (!subject || !parsed) continue;
      var key = subject.toLowerCase() + '|' + parsed.text;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ subject: subject, date: parsed.text });
    }
    return out;
  }

  function compareStrings(a, b) {
    var left = String(a);
    var right = String(b);
    return left < right ? -1 : left > right ? 1 : 0;
  }

  function compareExams(a, b) {
    return compareStrings(a.date, b.date) || compareStrings(a.subject, b.subject);
  }

  /** Upcoming (today or later, IST) exams sorted by date, then subject. */
  function sortUpcoming(exams, now) {
    return normalizeExams(exams)
      .filter(function (exam) {
        var days = daysUntil(exam.date, now);
        return days !== null && days >= 0;
      })
      .sort(compareExams);
  }

  /** Nearest upcoming exam (a plain {subject, date} copy), or null. */
  function nextExam(exams, now) {
    var upcoming = sortUpcoming(exams, now);
    return upcoming.length ? upcoming[0] : null;
  }

  /** Pure add: normalized list including `exam` when valid/new/under cap. */
  function addExam(exams, exam) {
    return normalizeExams([].concat(Array.isArray(exams) ? exams : [], [exam]));
  }

  /** Pure remove of the exact subject+date entry (subject trimmed). */
  function removeExam(exams, subject, date) {
    var targetSubject = cleanSubject(subject);
    var parsed = parseDateOnly(date);
    if (!targetSubject || !parsed) return normalizeExams(exams);
    return normalizeExams(exams).filter(function (exam) {
      return !(exam.subject === targetSubject && exam.date === parsed.text);
    });
  }

  /**
   * 'LDCE today' | 'LDCE tomorrow' | 'LDCE in 3 days' for an upcoming
   * exam; null when invalid or past (the chip only claims upcoming).
   */
  function countdownLabel(exam, now) {
    if (!exam || typeof exam !== 'object') return null;
    var subject = cleanSubject(exam.subject);
    var days = daysUntil(exam.date, now);
    if (!subject || days === null || days < 0) return null;
    if (days === 0) return subject + ' today';
    if (days === 1) return subject + ' tomorrow';
    return subject + ' in ' + days + ' days';
  }

  function resolveStorage(storage) {
    if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') return storage;
    try {
      var root = typeof window !== 'undefined' ? window : globalThis;
      var store = root && root.localStorage;
      if (store && typeof store.getItem === 'function' && typeof store.setItem === 'function') return store;
    } catch (_) { /* private mode may throw on access */ }
    return null;
  }

  /** Saved exams (normalized, capped); [] on any storage/parse failure. */
  function loadExams(storage) {
    var store = resolveStorage(storage);
    if (!store) return [];
    try {
      var raw = store.getItem(STORAGE_KEY);
      if (typeof raw !== 'string' || !raw) return [];
      return normalizeExams(JSON.parse(raw));
    } catch (_) {
      return [];
    }
  }

  /**
   * Persists the normalized list. Returns the saved copies, or null
   * when storage is unavailable (quota/private mode) so callers never
   * fake a successful save.
   */
  function saveExams(exams, storage) {
    var store = resolveStorage(storage);
    if (!store) return null;
    var normalized = normalizeExams(exams);
    try {
      store.setItem(STORAGE_KEY, JSON.stringify(normalized));
      return normalized;
    } catch (_) {
      return null;
    }
  }

  var api = {
    STORAGE_KEY: STORAGE_KEY,
    MAX_EXAMS: MAX_EXAMS,
    isValidDateString: isValidDateString,
    daysUntil: daysUntil,
    classify: classify,
    normalizeExams: normalizeExams,
    sortUpcoming: sortUpcoming,
    nextExam: nextExam,
    addExam: addExam,
    removeExam: removeExam,
    countdownLabel: countdownLabel,
    loadExams: loadExams,
    saveExams: saveExams
  };

  var root = typeof window !== 'undefined' ? window : globalThis;
  if (root) root.ExamPlanner = api;
  if (typeof module !== 'undefined' && module && module.exports) module.exports = api;
})();
