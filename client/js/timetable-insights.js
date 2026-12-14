(function () {
    'use strict';

    /**
     * Timetable Insights
     *
     * Pure, defensive helpers over timetable entries for UI and AI-assistant
     * consumption. Loaded as a plain browser script (like linkEncoding.js);
     * attaches `window.TimetableInsights`. No DOM, network, or storage access,
     * and no helper mutates its input.
     *
     * Expected entry shape (canonical):
     *   { day: 'Monday', subject: 'MATH101', start: 540, end: 600 }
     * where `start`/`end` are minutes since midnight (540 = 09:00) or
     * 'HH:MM' / 'h:MM AM' strings.
     *
     * Adaptation to client/js/pages/student-timetable.js: its
     * parseTimetableCell() returns
     *   { rawText, timeLabel, startTime, endTime, subject, subjectCode, details }
     * with `startTime`/`endTime` in minutes since midnight — but it does NOT
     * attach a day (the day only exists as the table column header or the
     * row's first column). Callers extracting entries from that model must
     * add `day` themselves before calling these helpers; entries with no
     * recognisable day are skipped. Those entries are otherwise accepted
     * as-is, as are entries carrying only a `timeLabel` such as
     * '9:00 AM - 10:00 AM' (both times are parsed out of the label).
     *
     * Accepted aliases: day <- day|dayName|weekday|dayIndex (full name,
     * 3-letter abbreviation, or JS-style number 0=Sunday..6=Saturday);
     * subject <- subject|subjectCode|name|title;
     * start <- startTime|start|startMinutes|from;
     * end <- endTime|end|endMinutes|to.
     *
     * Malformed entries (non-objects, unknown day, unparseable times,
     * end <= start, out-of-range times) are skipped, never thrown on.
     * Placeholder cells mirroring parseTimetableCell ('-', 'break', 'lunch',
     * 'free' as the whole subject/rawText) are also skipped.
     *
     * Normalized entries returned by these helpers have the shape:
     *   { day, dayIndex, subject, subjectCode, start, end, startTime,
     *     endTime, durationMinutes, details, room, timeLabel, source }
     * (`start`/`end` and `startTime`/`endTime` are the same minutes-since-
     * midnight values; `source` is the original entry object.)
     */

    // Mirrors DAY_NAMES in client/js/pages/student-timetable.js (0 = Sunday).
    const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    // Presentation order for a week view: Monday first, Sunday last.
    const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

    const DAY_LOOKUP = {
        sunday: 0, sun: 0,
        monday: 1, mon: 1,
        tuesday: 2, tue: 2, tues: 2,
        wednesday: 3, wed: 3,
        thursday: 4, thu: 4, thur: 4, thurs: 4,
        friday: 5, fri: 5,
        saturday: 6, sat: 6
    };

    function firstDefined(obj, keys) {
        for (const key of keys) {
            if (obj[key] !== undefined && obj[key] !== null) return obj[key];
        }
        return undefined;
    }

    function toTrimmedString(value) {
        if (typeof value === 'string') return value.trim();
        if (typeof value === 'number' && Number.isFinite(value)) return String(value);
        return '';
    }

    function parseDayIndex(value) {
        if (value instanceof Date) {
            return Number.isNaN(value.getTime()) ? null : value.getDay();
        }
        if (typeof value === 'number') {
            return Number.isInteger(value) && value >= 0 && value <= 6 ? value : null;
        }
        if (typeof value === 'string') {
            const trimmed = value.trim().toLowerCase().replace(/\.$/, '');
            if (/^[0-6]$/.test(trimmed)) return Number(trimmed);
            return Object.prototype.hasOwnProperty.call(DAY_LOOKUP, trimmed)
                ? DAY_LOOKUP[trimmed]
                : null;
        }
        return null;
    }

    // Parses a single time token ('9:00', '09:00 AM', '21:30') or a number /
    // Date into minutes since midnight. Returns null when unparseable.
    // Numeric input is minutes since midnight (the startTime/endTime units
    // used by student-timetable.js), NOT an HHMM value like 900.
    function parseMinutesValue(value) {
        if (value instanceof Date) {
            return Number.isNaN(value.getTime()) ? null : value.getHours() * 60 + value.getMinutes();
        }
        if (typeof value === 'number') {
            if (!Number.isFinite(value)) return null;
            const minutes = Math.floor(value);
            return minutes >= 0 && minutes <= 1440 ? minutes : null;
        }
        if (typeof value === 'string') {
            const match = value.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i);
            if (!match) return null;
            let hours = Number(match[1]);
            const minutes = Number(match[2]);
            const meridian = (match[3] || '').toUpperCase();
            if (minutes > 59) return null;
            if (meridian) {
                if (hours < 1 || hours > 12) return null;
                if (meridian === 'PM' && hours < 12) hours += 12;
                if (meridian === 'AM' && hours === 12) hours = 0;
            } else if (hours === 24 && minutes === 0) {
                return 1440;
            } else if (hours > 23) {
                return null;
            }
            return hours * 60 + minutes;
        }
        return null;
    }

    // Extracts the first two time tokens from a range string such as
    // '9:00 AM - 10:00 AM' or '09:00 to 10:00'. Returns [start, end] or null.
    function parseTimeRange(value) {
        if (typeof value !== 'string') return null;
        const matches = value.match(/\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?/gi);
        if (!matches || matches.length < 2) return null;
        const start = parseMinutesValue(matches[0]);
        const end = parseMinutesValue(matches[1]);
        return start === null || end === null ? null : [start, end];
    }

    function formatClock(minutes) {
        const safe = Math.max(0, Math.min(1440, Math.floor(minutes) || 0));
        const hours = Math.floor(safe / 60);
        const mins = safe % 60;
        return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
    }

    function formatDuration(minutes) {
        const safe = Math.max(0, Math.floor(minutes) || 0);
        if (safe < 60) return `${safe}m`;
        const hours = Math.floor(safe / 60);
        const remainder = safe % 60;
        return remainder ? `${hours}h ${remainder}m` : `${hours}h`;
    }

    function plural(count, singular, pluralForm) {
        return count === 1 ? singular : pluralForm;
    }

    function normalizeEntry(entry) {
        try {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;

            let subject = '';
            for (const key of ['subject', 'subjectCode', 'name', 'title']) {
                subject = toTrimmedString(entry[key]);
                if (subject) break;
            }
            const rawText = toTrimmedString(entry.rawText);
            if (/^(-|break|lunch|free)$/i.test(subject) || /^(-|break|lunch|free)$/i.test(rawText)) {
                return null;
            }

            const startRaw = firstDefined(entry, ['startTime', 'start', 'startMinutes', 'from']);
            const endRaw = firstDefined(entry, ['endTime', 'end', 'endMinutes', 'to']);
            let start = parseMinutesValue(startRaw);
            let end = parseMinutesValue(endRaw);

            if ((start === null || end === null) && typeof startRaw === 'string') {
                const range = parseTimeRange(startRaw);
                if (range) {
                    if (start === null) start = range[0];
                    if (end === null) end = range[1];
                }
            }
            if (start === null || end === null) {
                const range = parseTimeRange(firstDefined(entry, ['timeLabel', 'time', 'slot']));
                if (range) {
                    if (start === null) start = range[0];
                    if (end === null) end = range[1];
                }
            }

            let dayIndex = parseDayIndex(firstDefined(entry, ['day', 'dayName', 'weekday', 'dayIndex']));
            if (dayIndex === null) {
                // Fall back to the weekday of a Date-valued start/end.
                for (const raw of [startRaw, endRaw]) {
                    if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
                        dayIndex = raw.getDay();
                        break;
                    }
                }
            }

            if (dayIndex === null || start === null || end === null) return null;
            if (start < 0 || start > 1439 || end < 1 || end > 1440 || end <= start) return null;

            const room = toTrimmedString(entry.room) || toTrimmedString(entry.location);
            const details = toTrimmedString(entry.details) || room;
            const subjectCode = toTrimmedString(entry.subjectCode) || null;
            const timeLabel = toTrimmedString(entry.timeLabel) || `${formatClock(start)} - ${formatClock(end)}`;

            return {
                day: DAY_NAMES[dayIndex],
                dayIndex,
                subject,
                subjectCode,
                start,
                end,
                startTime: start,
                endTime: end,
                durationMinutes: end - start,
                details,
                room,
                timeLabel,
                source: entry
            };
        } catch (error) {
            return null;
        }
    }

    function weekOrderIndex(dayIndex) {
        return (dayIndex + 6) % 7;
    }

    function compareEntries(a, b) {
        return (weekOrderIndex(a.dayIndex) - weekOrderIndex(b.dayIndex))
            || (a.start - b.start)
            || (a.end - b.end)
            || String(a.subject).localeCompare(String(b.subject));
    }

    function collectEntries(entries) {
        if (!Array.isArray(entries)) return { valid: [], skipped: 0 };
        const valid = [];
        let skipped = 0;
        for (const entry of entries) {
            const normalized = normalizeEntry(entry);
            if (normalized) valid.push(normalized);
            else skipped += 1;
        }
        valid.sort(compareEntries);
        return { valid, skipped };
    }

    function buildDaySummary(dayIndex, dayEntries) {
        // Merge overlapping/touching intervals: `busyMinutes` is the time
        // actually covered (overlaps counted once), while `totalMinutes`
        // sums individual durations (overlaps counted per entry). Free gaps
        // are the spaces between merged blocks — never before the first
        // entry or after the last one.
        const merged = [];
        for (const entry of dayEntries) {
            const last = merged[merged.length - 1];
            if (!last || entry.start > last.end) {
                merged.push({ start: entry.start, end: entry.end });
            } else if (entry.end > last.end) {
                last.end = entry.end;
            }
        }

        const gaps = [];
        for (let i = 1; i < merged.length; i += 1) {
            gaps.push({
                start: merged[i - 1].end,
                end: merged[i].start,
                minutes: merged[i].start - merged[i - 1].end
            });
        }

        const subjectCountsMap = new Map();
        for (const entry of dayEntries) {
            if (entry.subject) {
                subjectCountsMap.set(entry.subject, (subjectCountsMap.get(entry.subject) || 0) + 1);
            }
        }

        return {
            day: DAY_NAMES[dayIndex],
            dayIndex,
            count: dayEntries.length,
            subjects: Array.from(subjectCountsMap.keys()),
            subjectCounts: Object.fromEntries(subjectCountsMap),
            totalMinutes: dayEntries.reduce((sum, entry) => sum + entry.durationMinutes, 0),
            busyMinutes: merged.reduce((sum, block) => sum + (block.end - block.start), 0),
            freeGapMinutes: gaps.reduce((sum, gap) => sum + gap.minutes, 0),
            gaps,
            firstStart: dayEntries.length ? dayEntries[0].start : null,
            lastEnd: dayEntries.length ? Math.max(...dayEntries.map((entry) => entry.end)) : null,
            entries: dayEntries
        };
    }

    function buildWeekSummary(valid, skipped) {
        const days = {};
        const weekSubjects = [];
        const seenSubjects = new Set();
        let totalMinutes = 0;
        let busyMinutes = 0;
        let freeGapMinutes = 0;
        let daysWithClasses = 0;

        for (const dayIndex of WEEK_ORDER) {
            const summary = buildDaySummary(dayIndex, valid.filter((entry) => entry.dayIndex === dayIndex));
            days[summary.day] = summary;
            totalMinutes += summary.totalMinutes;
            busyMinutes += summary.busyMinutes;
            freeGapMinutes += summary.freeGapMinutes;
            if (summary.count > 0) daysWithClasses += 1;
            for (const subject of summary.subjects) {
                if (!seenSubjects.has(subject)) {
                    seenSubjects.add(subject);
                    weekSubjects.push(subject);
                }
            }
        }

        return {
            days,
            totalEntries: valid.length,
            skippedEntries: skipped,
            totalMinutes,
            busyMinutes,
            freeGapMinutes,
            subjects: weekSubjects,
            subjectCount: weekSubjects.length,
            daysWithClasses
        };
    }

    function buildClashes(valid) {
        const clashes = [];
        for (let i = 0; i < valid.length; i += 1) {
            for (let j = i + 1; j < valid.length; j += 1) {
                const a = valid[i];
                const b = valid[j];
                if (a.dayIndex !== b.dayIndex) break;
                // Entries are start-sorted within a day, so once b starts at
                // or after a ends, no later entry can clash with a either.
                // Touching endpoints (end === start) are back-to-back, not a clash.
                if (b.start >= a.end) break;
                if (a.start < b.end && b.start < a.end) {
                    const overlapStart = Math.max(a.start, b.start);
                    const overlapEnd = Math.min(a.end, b.end);
                    clashes.push({
                        day: a.day,
                        dayIndex: a.dayIndex,
                        a,
                        b,
                        subjects: [a.subject, b.subject],
                        overlapStart,
                        overlapEnd,
                        overlapMinutes: overlapEnd - overlapStart
                    });
                }
            }
        }
        return clashes;
    }

    /**
     * summarizeWeek(entries)
     * Per-day counts, subjects, total minutes, and free-gap minutes for the
     * week, plus week totals. All seven days are always present in `days`
     * (Monday-first insertion order); empty days have zero counts/null bounds.
     */
    function summarizeWeek(entries) {
        const { valid, skipped } = collectEntries(entries);
        return buildWeekSummary(valid, skipped);
    }

    /**
     * findClashes(entries)
     * Overlapping entry pairs on the same day, sorted by week order then
     * start time. Each item: { day, dayIndex, a, b, subjects, overlapStart,
     * overlapEnd, overlapMinutes } where a/b are normalized entries.
     * Back-to-back entries (one ends when the other starts) do not clash.
     */
    function findClashes(entries) {
        const { valid } = collectEntries(entries);
        return buildClashes(valid);
    }

    function resolveNow(now) {
        const reference = now === undefined ? new Date() : now;
        if (reference instanceof Date) {
            if (Number.isNaN(reference.getTime())) return null;
            return {
                dayIndex: reference.getDay(),
                minutes: reference.getHours() * 60 + reference.getMinutes()
            };
        }
        if (reference && typeof reference === 'object' && !Array.isArray(reference)) {
            const dayIndex = parseDayIndex(firstDefined(reference, ['day', 'dayName', 'weekday', 'dayIndex']));
            let minutes = parseMinutesValue(firstDefined(reference, ['minutes', 'timeMinutes', 'startTime', 'start']));
            if (minutes === null && reference.time !== undefined) {
                minutes = parseMinutesValue(reference.time);
            }
            if (dayIndex === null || minutes === null) return null;
            return { dayIndex, minutes };
        }
        return null;
    }

    /**
     * nextClass(entries, now)
     * The next upcoming normalized entry today or tomorrow, or null.
     * `now` may be a Date, { day, minutes } / { dayIndex, minutes }, or
     * omitted (current local time); any other value yields null. An entry
     * counts as upcoming only when it starts strictly after `now` — an
     * in-progress or just-starting class is not "next" (mirroring
     * student-timetable.js). The search window is today plus tomorrow only:
     * it returns null when nothing starts in that window, even if later
     * days have classes. The result is the normalized entry augmented with
     * `daysAhead` (0 or 1), `isToday`, and `startsInMinutes`.
     */
    function nextClass(entries, now) {
        const resolved = resolveNow(now);
        if (!resolved) return null;
        const { valid } = collectEntries(entries);

        for (let daysAhead = 0; daysAhead <= 1; daysAhead += 1) {
            const targetDay = (resolved.dayIndex + daysAhead) % 7;
            const candidates = valid
                .filter((entry) => entry.dayIndex === targetDay
                    && (daysAhead === 1 || entry.start > resolved.minutes))
                .sort((a, b) => (a.start - b.start)
                    || (a.end - b.end)
                    || String(a.subject).localeCompare(String(b.subject)));
            if (candidates.length) {
                const next = candidates[0];
                return Object.assign({}, next, {
                    daysAhead,
                    isToday: daysAhead === 0,
                    startsInMinutes: daysAhead === 0
                        ? next.start - resolved.minutes
                        : (1440 - resolved.minutes) + next.start
                });
            }
        }
        return null;
    }

    /**
     * friendlySummary(entries)
     * Short plain-text lines for a UI list or an AI assistant (join with
     * '\n' for a single text block): one week-overview line, one line per
     * day that has classes, and one line per clash. Times are 24-hour
     * 'HH:MM'. Returns ['No classes scheduled this week.'] when there are
     * no valid entries.
     */
    function friendlySummary(entries) {
        const { valid, skipped } = collectEntries(entries);
        if (!valid.length) return ['No classes scheduled this week.'];

        const summary = buildWeekSummary(valid, skipped);
        const lines = [];

        let overview = `This week: ${summary.totalEntries} ${plural(summary.totalEntries, 'class', 'classes')}`;
        if (summary.subjectCount > 0) {
            overview += ` across ${summary.subjectCount} ${plural(summary.subjectCount, 'subject', 'subjects')}`;
        }
        overview += ` (${formatDuration(summary.totalMinutes)} of classes).`;
        lines.push(overview);

        for (const dayIndex of WEEK_ORDER) {
            const daySummary = summary.days[DAY_NAMES[dayIndex]];
            if (!daySummary.count) continue;
            let line = `${daySummary.day}: ${daySummary.count} ${plural(daySummary.count, 'class', 'classes')}, ${formatDuration(daySummary.totalMinutes)} total`;
            if (daySummary.freeGapMinutes > 0) {
                line += `, ${formatDuration(daySummary.freeGapMinutes)} free between classes`;
            }
            const entryList = daySummary.entries.map((entry) => {
                let label = `${formatClock(entry.start)}-${formatClock(entry.end)} ${entry.subject || 'Unnamed class'}`;
                if (entry.room) label += ` @ ${entry.room}`;
                return label;
            }).join(', ');
            lines.push(`${line}: ${entryList}`);
        }

        for (const clash of buildClashes(valid)) {
            const aLabel = clash.a.subject || 'Unnamed class';
            const bLabel = clash.b.subject || 'Unnamed class';
            lines.push(
                `Clash on ${clash.day}: ${aLabel} (${formatClock(clash.a.start)}-${formatClock(clash.a.end)})`
                + ` overlaps ${bLabel} (${formatClock(clash.b.start)}-${formatClock(clash.b.end)})`
                + ` by ${formatDuration(clash.overlapMinutes)}.`
            );
        }

        return lines;
    }

    window.TimetableInsights = {
        summarizeWeek,
        findClashes,
        nextClass,
        friendlySummary
    };
})();
