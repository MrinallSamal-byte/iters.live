/**
 * @jest-environment jsdom
 */
const fs = require('fs');
const path = require('path');

const sourcePath = path.join(__dirname, '..', 'client', 'js', 'timetable-insights.js');
const moduleSource = fs.readFileSync(sourcePath, 'utf8');

function createTimetableInsights() {
  const fakeWindow = {};
  const factory = new Function('window', `${moduleSource}\nreturn window.TimetableInsights;`);
  return factory(fakeWindow);
}

const entry = (day, subject, start, end, extra = {}) => ({ day, subject, start, end, ...extra });

describe('TimetableInsights module', () => {
  it('attaches the four helpers to window on production load', () => {
    expect(() => require('../client/js/timetable-insights.js')).not.toThrow();
    expect(window.TimetableInsights).toBeDefined();
    ['summarizeWeek', 'findClashes', 'nextClass', 'friendlySummary', 'findFreeSlots', 'formatFreeSlots', 'friendlyFreeSlots'].forEach((key) => {
      expect(typeof window.TimetableInsights[key]).toBe('function');
    });
  });

  it('never throws on garbage input', () => {
    const TimetableInsights = createTimetableInsights();
    const garbage = [undefined, null, 42, 'x', {}, [null, undefined, 42, 'x', [], {}]];
    for (const input of garbage) {
      expect(() => TimetableInsights.summarizeWeek(input)).not.toThrow();
      expect(() => TimetableInsights.findClashes(input)).not.toThrow();
      expect(() => TimetableInsights.friendlySummary(input)).not.toThrow();
      expect(() => TimetableInsights.nextClass(input, { day: 'Monday', minutes: 0 })).not.toThrow();
      expect(() => TimetableInsights.findFreeSlots(input, { day: 'Monday' })).not.toThrow();
      expect(() => TimetableInsights.formatFreeSlots(input)).not.toThrow();
      expect(() => TimetableInsights.friendlyFreeSlots(input, { day: 'Monday' })).not.toThrow();
    }
  });

  it('does not mutate frozen input', () => {
    const TimetableInsights = createTimetableInsights();
    const late = Object.freeze(entry('Monday', 'LATE101', 660, 720));
    const early = Object.freeze(entry('Monday', 'EARLY101', 540, 600));
    const entries = Object.freeze([late, early]);

    expect(() => TimetableInsights.summarizeWeek(entries)).not.toThrow();
    TimetableInsights.findClashes(entries);
    TimetableInsights.friendlySummary(entries);
    const next = TimetableInsights.nextClass(entries, { day: 'Monday', minutes: 0 });

    expect(entries[0]).toBe(late);
    expect(Object.keys(late)).not.toContain('dayIndex');
    expect(next.source).toBe(early);
  });
});

describe('summarizeWeek', () => {
  it.each([undefined, null, 42, 'x', {}])('returns a zeroed week for non-array input %p', (input) => {
    const TimetableInsights = createTimetableInsights();
    const summary = TimetableInsights.summarizeWeek(input);
    expect(summary.totalEntries).toBe(0);
    expect(summary.skippedEntries).toBe(0);
    expect(summary.totalMinutes).toBe(0);
    expect(summary.subjects).toEqual([]);
    expect(summary.subjectCount).toBe(0);
    expect(summary.daysWithClasses).toBe(0);
    expect(Object.keys(summary.days)).toEqual([
      'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'
    ]);
    for (const day of Object.values(summary.days)) {
      expect(day.count).toBe(0);
      expect(day.subjects).toEqual([]);
      expect(day.totalMinutes).toBe(0);
      expect(day.freeGapMinutes).toBe(0);
      expect(day.gaps).toEqual([]);
      expect(day.firstStart).toBeNull();
      expect(day.lastEnd).toBeNull();
    }
  });

  it('returns a zeroed week for empty and malformed-only arrays', () => {
    const TimetableInsights = createTimetableInsights();
    expect(TimetableInsights.summarizeWeek([]).totalEntries).toBe(0);
    const summary = TimetableInsights.summarizeWeek([null, 'x', {}]);
    expect(summary.totalEntries).toBe(0);
    expect(summary.skippedEntries).toBe(3);
  });

  it('summarizes per-day counts, subjects, minutes and free gaps (unsorted input)', () => {
    const TimetableInsights = createTimetableInsights();
    const summary = TimetableInsights.summarizeWeek([
      entry('Monday', 'CSE201', 630, 690),
      entry('Tuesday', 'PHY101', 540, 600),
      entry('Monday', 'MATH101', 540, 600)
    ]);

    expect(summary.totalEntries).toBe(3);
    expect(summary.totalMinutes).toBe(180);
    expect(summary.busyMinutes).toBe(180);
    expect(summary.freeGapMinutes).toBe(30);
    expect(summary.subjects).toEqual(['MATH101', 'CSE201', 'PHY101']);
    expect(summary.subjectCount).toBe(3);
    expect(summary.daysWithClasses).toBe(2);

    const monday = summary.days.Monday;
    expect(monday.count).toBe(2);
    expect(monday.subjects).toEqual(['MATH101', 'CSE201']);
    expect(monday.subjectCounts).toEqual({ MATH101: 1, CSE201: 1 });
    expect(monday.totalMinutes).toBe(120);
    expect(monday.busyMinutes).toBe(120);
    expect(monday.freeGapMinutes).toBe(30);
    expect(monday.gaps).toEqual([{ start: 600, end: 630, minutes: 30 }]);
    expect(monday.firstStart).toBe(540);
    expect(monday.lastEnd).toBe(690);
    expect(monday.entries.map((e) => e.subject)).toEqual(['MATH101', 'CSE201']);

    expect(summary.days.Tuesday.count).toBe(1);
    expect(summary.days.Wednesday.count).toBe(0);
  });

  it('counts overlaps in totalMinutes but once in busyMinutes, with no negative gaps', () => {
    const TimetableInsights = createTimetableInsights();
    const summary = TimetableInsights.summarizeWeek([
      entry('Tuesday', 'A101', 540, 630),
      entry('Tuesday', 'B101', 600, 660)
    ]);
    const tuesday = summary.days.Tuesday;
    expect(tuesday.totalMinutes).toBe(150);
    expect(tuesday.busyMinutes).toBe(120);
    expect(tuesday.freeGapMinutes).toBe(0);
    expect(tuesday.gaps).toEqual([]);
    expect(tuesday.lastEnd).toBe(660);
  });

  it('deduplicates subjects and counts repeats, treating touching entries as back-to-back', () => {
    const TimetableInsights = createTimetableInsights();
    const summary = TimetableInsights.summarizeWeek([
      entry('Monday', 'MATH101', 540, 600),
      entry('Monday', 'MATH101', 600, 660),
      entry('Monday', 'CSE201', 660, 720)
    ]);
    const monday = summary.days.Monday;
    expect(monday.count).toBe(3);
    expect(monday.subjects).toEqual(['MATH101', 'CSE201']);
    expect(monday.subjectCounts).toEqual({ MATH101: 2, CSE201: 1 });
    expect(monday.busyMinutes).toBe(180);
    expect(monday.freeGapMinutes).toBe(0);
  });

  it('skips malformed and placeholder entries and reports the skipped count', () => {
    const TimetableInsights = createTimetableInsights();
    const summary = TimetableInsights.summarizeWeek([
      entry('Monday', 'MATH101', 540, 600),
      null,
      'x',
      {},
      entry('Funday', 'X101', 540, 600),
      entry('Monday', 'X101', 600, 540),
      entry('Monday', 'X101', '25:00', '26:00'),
      entry('Monday', 'Lunch', 720, 780),
      // student-timetable.js shape without a day attached: must be skipped
      { subject: 'NO_DAY101', subjectCode: 'NO_DAY101', startTime: 540, endTime: 600 }
    ]);
    expect(summary.totalEntries).toBe(1);
    expect(summary.skippedEntries).toBe(8);
    expect(summary.days.Monday.subjects).toEqual(['MATH101']);
  });

  it('accepts the student-timetable.js entry shape with a day attached', () => {
    const TimetableInsights = createTimetableInsights();
    const summary = TimetableInsights.summarizeWeek([
      {
        day: 'Wednesday',
        subject: 'CHE101',
        subjectCode: 'CHE101',
        startTime: 540,
        endTime: 600,
        timeLabel: '9:00 AM - 10:00 AM',
        rawText: '9:00 AM to 10:00 AM CHE101'
      }
    ]);
    const wednesday = summary.days.Wednesday;
    expect(wednesday.count).toBe(1);
    expect(wednesday.entries[0].start).toBe(540);
    expect(wednesday.entries[0].startTime).toBe(540);
    expect(wednesday.entries[0].subjectCode).toBe('CHE101');
  });

  it('accepts string times, abbreviated/lowercase days and a timeLabel-only entry', () => {
    const TimetableInsights = createTimetableInsights();
    const summary = TimetableInsights.summarizeWeek([
      { day: 'tue', subject: 'X101', start: '9:00 AM', end: '10:00 AM' },
      { day: 'Wednesday', subject: 'CHE101', subjectCode: 'CHE101', startTime: null, endTime: null, timeLabel: '9:00 AM - 10:00 AM' }
    ]);
    expect(summary.days.Tuesday.entries[0].start).toBe(540);
    expect(summary.days.Tuesday.entries[0].end).toBe(600);
    expect(summary.days.Tuesday.entries[0].timeLabel).toBe('09:00 - 10:00');
    expect(summary.days.Wednesday.entries[0].start).toBe(540);
    expect(summary.days.Wednesday.entries[0].end).toBe(600);
  });

  it('accepts numeric JS-style days (0 = Sunday) and a midnight start of 0', () => {
    const TimetableInsights = createTimetableInsights();
    const summary = TimetableInsights.summarizeWeek([
      entry(1, 'MON101', 540, 600),
      entry(0, 'SUN101', 540, 600),
      entry('Friday', 'EARLY101', 0, 60)
    ]);
    expect(summary.days.Monday.count).toBe(1);
    expect(summary.days.Sunday.count).toBe(1);
    expect(summary.days.Friday.count).toBe(1);
    expect(summary.days.Friday.firstStart).toBe(0);
    expect(summary.days.Friday.totalMinutes).toBe(60);
  });
});

describe('findClashes', () => {
  it('returns [] for empty, non-array and clash-free input', () => {
    const TimetableInsights = createTimetableInsights();
    expect(TimetableInsights.findClashes([])).toEqual([]);
    expect(TimetableInsights.findClashes(null)).toEqual([]);
    expect(TimetableInsights.findClashes([
      entry('Monday', 'A101', 540, 600),
      entry('Monday', 'B101', 630, 690),
      entry('Tuesday', 'C101', 540, 600)
    ])).toEqual([]);
  });

  it('does not treat back-to-back entries as a clash', () => {
    const TimetableInsights = createTimetableInsights();
    expect(TimetableInsights.findClashes([
      entry('Monday', 'A101', 540, 600),
      entry('Monday', 'B101', 600, 660)
    ])).toEqual([]);
  });

  it('detects a single overlapping pair with exact overlap bounds', () => {
    const TimetableInsights = createTimetableInsights();
    const clashes = TimetableInsights.findClashes([
      entry('Monday', 'CSE201', 570, 630),
      entry('Monday', 'MATH101', 540, 600)
    ]);
    expect(clashes).toHaveLength(1);
    expect(clashes[0].day).toBe('Monday');
    expect(clashes[0].dayIndex).toBe(1);
    expect(clashes[0].subjects).toEqual(['MATH101', 'CSE201']);
    expect(clashes[0].a.subject).toBe('MATH101');
    expect(clashes[0].b.subject).toBe('CSE201');
    expect(clashes[0].overlapStart).toBe(570);
    expect(clashes[0].overlapEnd).toBe(600);
    expect(clashes[0].overlapMinutes).toBe(30);
  });

  it('ignores same-time entries on different days', () => {
    const TimetableInsights = createTimetableInsights();
    expect(TimetableInsights.findClashes([
      entry('Monday', 'A101', 540, 600),
      entry('Tuesday', 'B101', 540, 600)
    ])).toEqual([]);
  });

  it('groups equivalent day spellings together', () => {
    const TimetableInsights = createTimetableInsights();
    const clashes = TimetableInsights.findClashes([
      entry('Monday', 'A101', 540, 600),
      entry('mon', 'B101', 570, 630),
      entry(1, 'C101', 660, 720)
    ]);
    expect(clashes).toHaveLength(1);
    expect(clashes[0].subjects).toEqual(['A101', 'B101']);
  });

  it('reports every pair of a triple overlap', () => {
    const TimetableInsights = createTimetableInsights();
    const clashes = TimetableInsights.findClashes([
      entry('Monday', 'A101', 540, 660),
      entry('Monday', 'B101', 570, 630),
      entry('Monday', 'C101', 600, 690)
    ]);
    expect(clashes).toHaveLength(3);
    expect(clashes.map((c) => c.overlapMinutes)).toEqual([60, 60, 30]);
  });

  it('clashes a long entry with each contained short entry, but not the shorts with each other', () => {
    const TimetableInsights = createTimetableInsights();
    const clashes = TimetableInsights.findClashes([
      entry('Wednesday', 'LONG101', 540, 720),
      entry('Wednesday', 'SHORT1', 570, 600),
      entry('Wednesday', 'SHORT2', 630, 660)
    ]);
    expect(clashes).toHaveLength(2);
    expect(clashes.map((c) => c.b.subject)).toEqual(['SHORT1', 'SHORT2']);
  });

  it('ignores malformed overlapping entries', () => {
    const TimetableInsights = createTimetableInsights();
    const clashes = TimetableInsights.findClashes([
      entry('Monday', 'A101', 540, 600),
      entry('Monday', 'BROKEN', 570, 540),
      entry('Funday', 'ALSO_BROKEN', 570, 630),
      entry('Monday', 'B101', 570, 630)
    ]);
    expect(clashes).toHaveLength(1);
    expect(clashes[0].subjects).toEqual(['A101', 'B101']);
  });
});

describe('nextClass', () => {
  const timetable = [
    entry('Monday', 'MATH101', 540, 600),
    entry('Monday', 'CSE201', 660, 720),
    entry('Tuesday', 'PHY101', 540, 600)
  ];

  it('returns the earliest later class today, regardless of input order', () => {
    const TimetableInsights = createTimetableInsights();
    const next = TimetableInsights.nextClass(
      [timetable[1], timetable[0], timetable[2]],
      { day: 'Monday', minutes: 480 }
    );
    expect(next.subject).toBe('MATH101');
    expect(next.day).toBe('Monday');
    expect(next.daysAhead).toBe(0);
    expect(next.isToday).toBe(true);
    expect(next.startsInMinutes).toBe(60);
  });

  it('skips in-progress and past classes', () => {
    const TimetableInsights = createTimetableInsights();
    const next = TimetableInsights.nextClass(timetable, { day: 'Monday', minutes: 570 });
    expect(next.subject).toBe('CSE201');
    expect(next.startsInMinutes).toBe(90);
  });

  it('does not return a class starting exactly now (strictly-after semantics)', () => {
    const TimetableInsights = createTimetableInsights();
    const next = TimetableInsights.nextClass(timetable, { day: 'Monday', minutes: 540 });
    expect(next.subject).toBe('CSE201');
  });

  it('falls through to the earliest class tomorrow with correct countdown', () => {
    const TimetableInsights = createTimetableInsights();
    const next = TimetableInsights.nextClass(timetable, { day: 'Monday', minutes: 960 });
    expect(next.subject).toBe('PHY101');
    expect(next.day).toBe('Tuesday');
    expect(next.daysAhead).toBe(1);
    expect(next.isToday).toBe(false);
    expect(next.startsInMinutes).toBe(1020);
  });

  it('wraps from Sunday evening to Monday', () => {
    const TimetableInsights = createTimetableInsights();
    const next = TimetableInsights.nextClass([
      entry('Sunday', 'SUN101', 540, 600),
      entry('Monday', 'MON101', 540, 600)
    ], { day: 'Sunday', minutes: 960 });
    expect(next.subject).toBe('MON101');
    expect(next.daysAhead).toBe(1);
  });

  it('searches the whole week cycle, not just today/tomorrow', () => {
    const TimetableInsights = createTimetableInsights();
    // Monday evening -> Wednesday class (daysAhead 2).
    const wednesday = TimetableInsights.nextClass(
      [entry('Wednesday', 'WED101', 540, 600)],
      { day: 'Monday', minutes: 960 }
    );
    expect(wednesday.subject).toBe('WED101');
    expect(wednesday.daysAhead).toBe(2);
    expect(wednesday.isToday).toBe(false);
    expect(wednesday.startsInMinutes).toBe(2 * 1440 + 540 - 960);
    // Only class is earlier today: next occurrence is same day next week.
    const nextWeek = TimetableInsights.nextClass(
      [entry('Monday', 'EARLY101', 540, 600)],
      { day: 'Monday', minutes: 960 }
    );
    expect(nextWeek.subject).toBe('EARLY101');
    expect(nextWeek.daysAhead).toBe(7);
    expect(nextWeek.startsInMinutes).toBe(7 * 1440 + 540 - 960);
  });

  it('finds Monday from Saturday evening across the week boundary', () => {
    const TimetableInsights = createTimetableInsights();
    const next = TimetableInsights.nextClass(
      [entry('Monday', 'MON101', 540, 600), entry('Saturday', 'SAT101', 540, 600)],
      { day: 'Saturday', minutes: 960 }
    );
    expect(next.subject).toBe('MON101');
    expect(next.day).toBe('Monday');
    expect(next.daysAhead).toBe(2);
    expect(next.startsInMinutes).toBe(2 * 1440 + 540 - 960);
  });

  it('treats a class starting exactly now as not next (strictly-after)', () => {
    const TimetableInsights = createTimetableInsights();
    const next = TimetableInsights.nextClass(
      [entry('Monday', 'ONLY101', 540, 600)],
      { day: 'Monday', minutes: 540 }
    );
    // The only occurrence today starts now, so next is a week later.
    expect(next.subject).toBe('ONLY101');
    expect(next.daysAhead).toBe(7);
    expect(next.startsInMinutes).toBe(7 * 1440);
  });

  it('returns null for empty, malformed-only and non-array entries', () => {
    const TimetableInsights = createTimetableInsights();
    const now = { day: 'Monday', minutes: 480 };
    expect(TimetableInsights.nextClass([], now)).toBeNull();
    expect(TimetableInsights.nextClass(null, now)).toBeNull();
    expect(TimetableInsights.nextClass([null, {}, entry('Funday', 'X', 1, 2)], now)).toBeNull();
  });

  it('returns null for invalid now values', () => {
    const TimetableInsights = createTimetableInsights();
    const invalidNows = [
      null,
      'Monday',
      540,
      { day: 'Funday', minutes: 10 },
      { day: 'Monday' },
      { minutes: 540 },
      new Date(NaN)
    ];
    for (const now of invalidNows) {
      expect(TimetableInsights.nextClass(timetable, now)).toBeNull();
    }
  });

  it('accepts a Date as now (2024-01-01 was a Monday) and string-time entries', () => {
    const TimetableInsights = createTimetableInsights();
    const nextFromDate = TimetableInsights.nextClass(timetable, new Date(2024, 0, 1, 9, 30));
    expect(nextFromDate.subject).toBe('CSE201');
    expect(nextFromDate.startsInMinutes).toBe(90);

    const nextFromStrings = TimetableInsights.nextClass(
      [{ day: 'Monday', subject: 'STR101', start: '11:00 AM', end: '12:00 PM' }],
      { dayIndex: 1, minutes: 540 }
    );
    expect(nextFromStrings.subject).toBe('STR101');
    expect(nextFromStrings.startsInMinutes).toBe(120);
  });

  it('defaults to the current time when now is omitted', () => {
    const TimetableInsights = createTimetableInsights();
    const allDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
      .map((day) => entry(day, 'DAILY101', 540, 600));
    const next = TimetableInsights.nextClass(allDays);
    expect(next).not.toBeNull();
    expect([0, 1]).toContain(next.daysAhead);
  });
});

describe('friendlySummary', () => {
  it('returns the empty line for empty, non-array and malformed-only input', () => {
    const TimetableInsights = createTimetableInsights();
    expect(TimetableInsights.friendlySummary([])).toEqual(['No classes scheduled this week.']);
    expect(TimetableInsights.friendlySummary(null)).toEqual(['No classes scheduled this week.']);
    expect(TimetableInsights.friendlySummary([
      entry('Funday', 'X101', 540, 600),
      entry('Monday', 'Lunch', 720, 780)
    ])).toEqual(['No classes scheduled this week.']);
  });

  it('produces exact overview and per-day lines', () => {
    const TimetableInsights = createTimetableInsights();
    const lines = TimetableInsights.friendlySummary([
      entry('Tuesday', 'PHY101', 540, 600),
      entry('Monday', 'CSE201', 630, 690),
      entry('Monday', 'MATH101', 540, 600)
    ]);
    expect(lines).toEqual([
      'This week: 3 classes across 3 subjects (3h of classes).',
      'Monday: 2 classes, 2h total, 30m free between classes: 09:00-10:00 MATH101, 10:30-11:30 CSE201',
      'Tuesday: 1 class, 1h total: 09:00-10:00 PHY101'
    ]);
    expect(lines.join('\n')).toContain('Monday: 2 classes');
  });

  it('uses singular forms for a single class and subject', () => {
    const TimetableInsights = createTimetableInsights();
    expect(TimetableInsights.friendlySummary([
      entry('Monday', 'MATH101', 540, 600)
    ])).toEqual([
      'This week: 1 class across 1 subject (1h of classes).',
      'Monday: 1 class, 1h total: 09:00-10:00 MATH101'
    ]);
  });

  it('adds a clash line per clash and omits clash lines when there are none', () => {
    const TimetableInsights = createTimetableInsights();
    const clashing = TimetableInsights.friendlySummary([
      entry('Monday', 'MATH101', 540, 600),
      entry('Monday', 'CSE201', 570, 630)
    ]);
    expect(clashing).toEqual([
      'This week: 2 classes across 2 subjects (2h of classes).',
      'Monday: 2 classes, 2h total: 09:00-10:00 MATH101, 09:30-10:30 CSE201',
      'Clash on Monday: MATH101 (09:00-10:00) overlaps CSE201 (09:30-10:30) by 30m.'
    ]);

    const clean = TimetableInsights.friendlySummary([entry('Monday', 'MATH101', 540, 600)]);
    expect(clean.some((line) => line.startsWith('Clash'))).toBe(false);
  });

  it('labels subject-less timed entries as Unnamed class and shows rooms', () => {
    const TimetableInsights = createTimetableInsights();
    const lines = TimetableInsights.friendlySummary([
      { day: 'Wednesday', start: 540, end: 600 },
      entry('Thursday', 'LAB101', 780, 900, { room: 'A-101' })
    ]);
    expect(lines[0]).toBe('This week: 2 classes across 1 subject (3h of classes).');
    expect(lines).toContain('Wednesday: 1 class, 1h total: 09:00-10:00 Unnamed class');
    expect(lines).toContain('Thursday: 1 class, 2h total: 13:00-15:00 LAB101 @ A-101');
    expect(lines.every((line) => typeof line === 'string')).toBe(true);
  });
});

describe('deep-audit: time parsing edges', () => {
  const mondayEntry = (TimetableInsights, input) => {
    const entryInput = { day: 'Monday', subject: 'EDGE101', ...input };
    return TimetableInsights.summarizeWeek([entryInput]).days.Monday.entries[0] || null;
  };

  it('parses 12-hour midnight/noon boundaries correctly', () => {
    const TimetableInsights = createTimetableInsights();
    expect(mondayEntry(TimetableInsights, { start: '12:00 AM', end: '1:00 AM' }).start).toBe(0);
    expect(mondayEntry(TimetableInsights, { start: '12:00 AM', end: '1:00 AM' }).end).toBe(60);
    expect(mondayEntry(TimetableInsights, { start: '12:30 AM', end: '12:00 PM' }).start).toBe(30);
    expect(mondayEntry(TimetableInsights, { start: '12:30 AM', end: '12:00 PM' }).end).toBe(720);
    expect(mondayEntry(TimetableInsights, { start: '12:00 PM', end: '1:00 PM' }).start).toBe(720);
    expect(mondayEntry(TimetableInsights, { start: '11:00 PM', end: '11:59 PM' }).end).toBe(1439);
  });

  it('accepts 24:00 only as an end (midnight), rejects it as a start', () => {
    const TimetableInsights = createTimetableInsights();
    expect(mondayEntry(TimetableInsights, { start: '23:00', end: '24:00' }).end).toBe(1440);
    expect(mondayEntry(TimetableInsights, { start: 1380, end: '24:00' }).timeLabel).toBe('23:00 - 24:00');
    expect(mondayEntry(TimetableInsights, { start: '24:00', end: '24:00' })).toBeNull();
    expect(mondayEntry(TimetableInsights, { start: '24:30', end: '24:30' })).toBeNull();
    expect(mondayEntry(TimetableInsights, { start: 1440, end: 1440 })).toBeNull();
  });

  it('rejects invalid meridian hours, minutes and seconds', () => {
    const TimetableInsights = createTimetableInsights();
    // 13 PM / 0 AM are not valid 12-hour clock values (strictness here is
    // safe for parser-shape input, which arrives as numeric startTime).
    expect(mondayEntry(TimetableInsights, { start: '13:00 PM', end: '2:00 PM' })).toBeNull();
    expect(mondayEntry(TimetableInsights, { start: '0:30 AM', end: '1:00 AM' })).toBeNull();
    expect(mondayEntry(TimetableInsights, { start: '9:60 AM', end: '10:00 AM' })).toBeNull();
    expect(mondayEntry(TimetableInsights, { start: '9:00:60 AM', end: '10:00 AM' })).toBeNull();
    expect(mondayEntry(TimetableInsights, { start: '25:00', end: '26:00' })).toBeNull();
  });

  it('accepts valid seconds (ignored) and dotted meridians', () => {
    const TimetableInsights = createTimetableInsights();
    expect(mondayEntry(TimetableInsights, { start: '9:00:30 AM', end: '10:00:59 AM' }).start).toBe(540);
    // Regression: '9:00 p.m.' must not silently parse as 09:00.
    const pm = mondayEntry(TimetableInsights, { timeLabel: '9:00 p.m. - 10:00 p.m.' });
    expect([pm.start, pm.end]).toEqual([1260, 1320]);
    const am = mondayEntry(TimetableInsights, { start: '9:00 a.m.', end: '10:00 a.m.' });
    expect([am.start, am.end]).toEqual([540, 600]);
  });

  it('truncates fractional numeric minutes and accepts numeric-string minutes', () => {
    const TimetableInsights = createTimetableInsights();
    expect(mondayEntry(TimetableInsights, { start: 540.9, end: 600.9 }).start).toBe(540);
    expect(mondayEntry(TimetableInsights, { start: 540.9, end: 600.9 }).end).toBe(600);
    expect(mondayEntry(TimetableInsights, { start: '540', end: '600' }).start).toBe(540);
    expect(mondayEntry(TimetableInsights, { start: '540', end: '600' }).end).toBe(600);
    expect(mondayEntry(TimetableInsights, { start: -1, end: 600 })).toBeNull();
    expect(mondayEntry(TimetableInsights, { start: -0.5, end: 600 })).toBeNull();
    expect(mondayEntry(TimetableInsights, { start: NaN, end: 600 })).toBeNull();
    expect(mondayEntry(TimetableInsights, { start: Infinity, end: 600 })).toBeNull();
  });

  it('does not fabricate time tokens from malformed digit runs in ranges', () => {
    const TimetableInsights = createTimetableInsights();
    // Regression: '123:45' previously yielded a 23:45 token via substring.
    expect(mondayEntry(TimetableInsights, { timeLabel: '123:45 - 23:59' })).toBeNull();
    expect(mondayEntry(TimetableInsights, { timeLabel: '9:000 - 10:00' })).toBeNull();
    expect(mondayEntry(TimetableInsights, { timeLabel: '9:00 - 10:00' }).start).toBe(540);
  });

  it('skips overnight and zero-length ranges instead of wrapping', () => {
    const TimetableInsights = createTimetableInsights();
    expect(mondayEntry(TimetableInsights, { timeLabel: '11:00 PM - 1:00 AM' })).toBeNull();
    expect(mondayEntry(TimetableInsights, { start: 1320, end: 60 })).toBeNull();
    expect(mondayEntry(TimetableInsights, { start: 540, end: 540 })).toBeNull();
    expect(mondayEntry(TimetableInsights, { start: 0, end: 1440 }).durationMinutes).toBe(1440);
  });

  it('parses a range carried only on the end alias', () => {
    const TimetableInsights = createTimetableInsights();
    const resolved = mondayEntry(TimetableInsights, { start: 540, end: '10:00 AM - 11:00 AM' });
    expect([resolved.start, resolved.end]).toEqual([540, 660]);
    const resolvedTime = mondayEntry(TimetableInsights, { start: 540, endTime: '10:00 AM - 12:00 PM' });
    expect(resolvedTime.end).toBe(720);
  });
});

describe('deep-audit: day aliases and alias fallback', () => {
  it('tolerates day case, surrounding quotes and trailing punctuation', () => {
    const TimetableInsights = createTimetableInsights();
    for (const day of ['Monday,', '"Monday"', "'Monday'", 'MONDAY.', 'monday;', ' Mon ']) {
      const summary = TimetableInsights.summarizeWeek([entry(day, 'X101', 540, 600)]);
      expect(summary.daysWithClasses).toBe(1);
      expect(summary.days.Monday.count).toBe(1);
    }
  });

  it('accepts zero-padded numeric-string days but rejects out-of-range days', () => {
    const TimetableInsights = createTimetableInsights();
    expect(TimetableInsights.summarizeWeek([entry('01', 'X101', 540, 600)]).days.Monday.count).toBe(1);
    expect(TimetableInsights.summarizeWeek([entry('06', 'X101', 540, 600)]).days.Saturday.count).toBe(1);
    expect(TimetableInsights.summarizeWeek([entry('7', 'X101', 540, 600)]).totalEntries).toBe(0);
    expect(TimetableInsights.summarizeWeek([entry('-1', 'X101', 540, 600)]).totalEntries).toBe(0);
    expect(TimetableInsights.summarizeWeek([entry('1.0', 'X101', 540, 600)]).totalEntries).toBe(0);
  });

  it('falls back to a later day alias when an earlier one is unparseable', () => {
    const TimetableInsights = createTimetableInsights();
    const summary = TimetableInsights.summarizeWeek([
      { day: 'Funday', dayName: 'Monday', subject: 'X101', start: 540, end: 600 }
    ]);
    expect(summary.days.Monday.count).toBe(1);
    const byIndex = TimetableInsights.summarizeWeek([
      { day: 'Funday', dayIndex: 2, subject: 'X101', start: 540, end: 600 }
    ]);
    expect(byIndex.days.Tuesday.count).toBe(1);
  });

  it('falls back to a later start alias when an earlier one is unparseable', () => {
    const TimetableInsights = createTimetableInsights();
    const summary = TimetableInsights.summarizeWeek([
      { day: 'Monday', subject: 'X101', startTime: 'garbage', start: 540, end: 600 }
    ]);
    expect(summary.days.Monday.entries[0].start).toBe(540);
  });
});

describe('deep-audit: duplicates and subject identity', () => {
  it('drops exact duplicates (counted as skipped) and never clashes a class with itself', () => {
    const TimetableInsights = createTimetableInsights();
    const duplicated = [entry('Monday', 'X101', 540, 600), entry('Monday', 'X101', 540, 600)];
    const summary = TimetableInsights.summarizeWeek(duplicated);
    expect(summary.totalEntries).toBe(1);
    expect(summary.skippedEntries).toBe(1);
    expect(summary.totalMinutes).toBe(60);
    expect(summary.busyMinutes).toBe(60);
    expect(TimetableInsights.findClashes(duplicated)).toEqual([]);
    expect(TimetableInsights.friendlySummary(duplicated)).toEqual([
      'This week: 1 class across 1 subject (1h of classes).',
      'Monday: 1 class, 1h total: 09:00-10:00 X101'
    ]);
  });

  it('keeps same-slot entries that differ by room (parallel sections) as a clash', () => {
    const TimetableInsights = createTimetableInsights();
    const sections = [
      entry('Monday', 'X101', 540, 600, { room: 'A-101' }),
      entry('Monday', 'X101', 540, 600, { room: 'B-202' })
    ];
    expect(TimetableInsights.summarizeWeek(sections).totalEntries).toBe(2);
    expect(TimetableInsights.findClashes(sections)).toHaveLength(1);
  });

  it('groups subjects case-insensitively under first-seen spelling', () => {
    const TimetableInsights = createTimetableInsights();
    const summary = TimetableInsights.summarizeWeek([
      entry('Monday', 'math101', 540, 600),
      entry('Monday', 'MATH101', 600, 660),
      entry('Tuesday', 'Math101', 540, 600)
    ]);
    expect(summary.subjects).toEqual(['math101']);
    expect(summary.subjectCount).toBe(1);
    expect(summary.days.Monday.subjects).toEqual(['math101']);
    expect(summary.days.Monday.subjectCounts).toEqual({ math101: 2 });
  });
});

describe('deep-audit: nextClass now resolution', () => {
  const timetable = [entry('Monday', 'LATE101', 660, 720)];

  it.each([
    [{ day: 'Monday', minutes: '540' }],
    [{ day: 'Funday', dayName: 'Monday', minutes: 540 }],
    [{ day: 'Monday', minutes: 'garbage', start: 540 }],
    [{ day: 'Monday', time: '9:00' }],
    [{ day: 'Monday', minutes: 540.9 }]
  ])('resolves now %p via string/fallback aliases', (now) => {
    const TimetableInsights = createTimetableInsights();
    const next = TimetableInsights.nextClass(timetable, now);
    expect(next.subject).toBe('LATE101');
    expect(next.startsInMinutes).toBe(120);
  });

  it('returns null (never throws) for a now object with a throwing getter', () => {
    const TimetableInsights = createTimetableInsights();
    const evilNow = {};
    Object.defineProperty(evilNow, 'day', { get() { throw new Error('boom'); } });
    expect(() => TimetableInsights.nextClass(timetable, evilNow)).not.toThrow();
    expect(TimetableInsights.nextClass(timetable, evilNow)).toBeNull();
  });
});

describe('deep-audit: determinism and purity', () => {
  it('orders same-slot ties deterministically regardless of input order', () => {
    const TimetableInsights = createTimetableInsights();
    const forward = TimetableInsights.summarizeWeek([
      entry('Monday', 'B101', 540, 600),
      entry('Monday', 'A101', 540, 600)
    ]);
    const reversed = TimetableInsights.summarizeWeek([
      entry('Monday', 'A101', 540, 600),
      entry('Monday', 'B101', 540, 600)
    ]);
    expect(forward.days.Monday.entries.map((e) => e.subject)).toEqual(['A101', 'B101']);
    expect(reversed.days.Monday.entries.map((e) => e.subject)).toEqual(['A101', 'B101']);
    // Repeated calls produce equal results and leave frozen input intact.
    const frozen = Object.freeze([
      Object.freeze(entry('Monday', 'B101', 540, 600)),
      Object.freeze(entry('Monday', 'A101', 540, 600))
    ]);
    expect(TimetableInsights.summarizeWeek(frozen)).toEqual(forward);
    expect(frozen.map((e) => e.subject)).toEqual(['B101', 'A101']);
  });

  it('keeps a __proto__ subject as a plain counted key without polluting prototypes', () => {
    const TimetableInsights = createTimetableInsights();
    const summary = TimetableInsights.summarizeWeek([
      entry('Monday', '__proto__', 540, 600),
      entry('Monday', 'constructor', 600, 660)
    ]);
    expect(Object.keys(summary.days.Monday.subjectCounts).sort()).toEqual(['__proto__', 'constructor']);
    expect(summary.days.Monday.subjectCounts.__proto__).toBe(1);
    expect({}.polluted).toBeUndefined();
  });
});

describe('findFreeSlots', () => {
  const ranges = (slots) => slots.map((s) => [s.start, s.end]);

  it('returns gaps between classes within the default window', () => {
    const TimetableInsights = createTimetableInsights();
    const slots = TimetableInsights.findFreeSlots([
      entry('Monday', 'A101', 540, 600), entry('Monday', 'B101', 720, 780)
    ], { day: 'Monday' });
    // 08:00-09:00 (60), 10:00-12:00 (120), 13:00-22:00
    expect(ranges(slots)).toEqual([[480, 540], [600, 720], [780, 1320]]);
    expect(slots[1]).toMatchObject({ day: 'Monday', dayIndex: 1, minutes: 120, durationMinutes: 120, timeLabel: '10:00 - 12:00' });
  });

  it('back-to-back classes leave no zero gap', () => {
    const TimetableInsights = createTimetableInsights();
    const slots = TimetableInsights.findFreeSlots([
      entry('Monday', 'A101', 540, 600), entry('Monday', 'B101', 600, 660)
    ], { day: 'Monday', minMinutes: 1 });
    expect(ranges(slots)).toEqual([[480, 540], [660, 1320]]);
  });

  it('merges overlapping classes before computing gaps', () => {
    const TimetableInsights = createTimetableInsights();
    const slots = TimetableInsights.findFreeSlots([
      entry('Monday', 'A101', 540, 660), entry('Monday', 'B101', 600, 720)
    ], { day: 'Monday' });
    expect(ranges(slots)).toEqual([[480, 540], [720, 1320]]);
  });

  it('clamps busy intervals and window boundaries', () => {
    const TimetableInsights = createTimetableInsights();
    const slots = TimetableInsights.findFreeSlots([
      entry('Monday', 'EARLY101', 0, 540), entry('Monday', 'LATE101', 1200, 1440)
    ], { day: 'Monday', windowStart: 480, windowEnd: 1320 });
    expect(ranges(slots)).toEqual([[540, 1200]]);
    const windowed = TimetableInsights.findFreeSlots([
      entry('Monday', 'A101', 540, 600)
    ], { day: 'Monday', windowStart: '10:00', windowEnd: '12:00', minMinutes: 30 });
    expect(ranges(windowed)).toEqual([[600, 720]]);
  });

  it('day with no entries is the whole window when >= minMinutes, else []', () => {
    const TimetableInsights = createTimetableInsights();
    expect(ranges(TimetableInsights.findFreeSlots([], { day: 'Tuesday' }))).toEqual([[480, 1320]]);
    expect(TimetableInsights.findFreeSlots([], { day: 'Tuesday', minMinutes: 900 })).toEqual([]);
    expect(ranges(TimetableInsights.findFreeSlots(null, { day: 2 }))).toEqual([[480, 1320]]);
  });

  it('respects minMinutes (exact length included, shorter excluded)', () => {
    const TimetableInsights = createTimetableInsights();
    const entries = [entry('Monday', 'A101', 540, 600), entry('Monday', 'B101', 660, 720)];
    expect(ranges(TimetableInsights.findFreeSlots(entries, { day: 'Monday', minMinutes: 60 })))
      .toContainEqual([600, 660]);
    expect(ranges(TimetableInsights.findFreeSlots(entries, { day: 'Monday', minMinutes: 61 })))
      .not.toContainEqual([600, 660]);
  });

  it('ignores other days and malformed entries', () => {
    const TimetableInsights = createTimetableInsights();
    const slots = TimetableInsights.findFreeSlots([
      entry('Tuesday', 'OTHER101', 480, 1320), null, {},
      entry('Funday', 'X101', 480, 1320), entry('Monday', 'BROKEN', 700, 600),
      entry('Monday', 'A101', 540, 600)
    ], { day: 'Monday' });
    expect(ranges(slots)).toEqual([[480, 540], [600, 1320]]);
  });

  it('returns [] for invalid day or inverted/empty window, never throws', () => {
    const TimetableInsights = createTimetableInsights();
    expect(TimetableInsights.findFreeSlots([], { day: 'Funday' })).toEqual([]);
    expect(TimetableInsights.findFreeSlots([], {})).toEqual([]);
    expect(TimetableInsights.findFreeSlots([])).toEqual([]);
    expect(TimetableInsights.findFreeSlots([], { day: 'Monday', windowStart: 1320, windowEnd: 480 })).toEqual([]);
    expect(TimetableInsights.findFreeSlots([], { day: 'Monday', windowStart: 600, windowEnd: 600 })).toEqual([]);
  });

  it('does not mutate frozen input', () => {
    const TimetableInsights = createTimetableInsights();
    const frozen = Object.freeze([Object.freeze(entry('Monday', 'A101', 540, 600))]);
    expect(() => TimetableInsights.findFreeSlots(frozen, { day: 'Monday' })).not.toThrow();
  });
});

describe('formatFreeSlots / friendlyFreeSlots', () => {
  it('formats total hours and ranges', () => {
    const TimetableInsights = createTimetableInsights();
    const slots = TimetableInsights.findFreeSlots([
      entry('Monday', 'A101', 540, 600), entry('Monday', 'B101', 660, 1320)
    ], { day: 'Monday' });
    // 08:00-09:00 + 10:00-11:00 = 2h
    expect(TimetableInsights.formatFreeSlots(slots)).toBe('Free after 2h: 08:00-09:00, 10:00-11:00');
    expect(TimetableInsights.friendlyFreeSlots([
      entry('Monday', 'A101', 540, 600), entry('Monday', 'B101', 660, 1320)
    ], { day: 'Monday' })).toBe('Free after 2h: 08:00-09:00, 10:00-11:00');
    expect(TimetableInsights.friendlyFreeSlots(slots)).toBe('Free after 2h: 08:00-09:00, 10:00-11:00');
  });

  it('formats sub-hour totals in minutes and empty input as empty string', () => {
    const TimetableInsights = createTimetableInsights();
    const slots = TimetableInsights.findFreeSlots([
      entry('Monday', 'A101', 480, 1320)
    ], { day: 'Monday', minMinutes: 0 });
    expect(slots).toEqual([]);
    expect(TimetableInsights.formatFreeSlots(slots)).toBe('');
    expect(TimetableInsights.formatFreeSlots(null)).toBe('');
    expect(TimetableInsights.friendlyFreeSlots([], { day: 'Funday' })).toBe('');
    const small = TimetableInsights.findFreeSlots([
      entry('Monday', 'A101', 510, 1320)
    ], { day: 'Monday', minMinutes: 30 });
    expect(TimetableInsights.formatFreeSlots(small)).toBe('Free after 30m: 08:00-08:30');
  });
});
