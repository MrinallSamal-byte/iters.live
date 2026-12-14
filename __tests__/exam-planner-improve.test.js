/**
 * @jest-environment jsdom
 */
const fs = require('fs');
const path = require('path');

const sourcePath = path.join(__dirname, '..', 'client', 'js', 'exam-planner.js');
const moduleSource = fs.readFileSync(sourcePath, 'utf8');

function createExamPlanner() {
  const fakeWindow = {};
  const factory = new Function('window', `${moduleSource}\nreturn window.ExamPlanner;`);
  return factory(fakeWindow);
}

const exam = (subject, date) => ({ subject, date });

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    map
  };
}

// IST = UTC+5:30. 18:30Z is IST midnight.
const BEFORE_IST_MIDNIGHT = new Date('2026-12-14T18:29:59.000Z'); // IST Dec 14, 23:59:59
const AT_IST_MIDNIGHT = new Date('2026-12-14T18:30:00.000Z'); // IST Dec 15, 00:00:00

describe('ExamPlanner module', () => {
  it('attaches helpers to window on production load', () => {
    expect(() => require('../client/js/exam-planner.js')).not.toThrow();
    expect(window.ExamPlanner).toBeDefined();
    ['daysUntil', 'classify', 'nextExam', 'sortUpcoming', 'normalizeExams',
      'addExam', 'removeExam', 'countdownLabel', 'loadExams', 'saveExams',
      'isValidDateString'].forEach((key) => {
      expect(typeof window.ExamPlanner[key]).toBe('function');
    });
    expect(window.ExamPlanner.STORAGE_KEY).toBe('iter_exam_dates');
    expect(window.ExamPlanner.MAX_EXAMS).toBe(20);
  });

  it('never throws on garbage input and does not mutate frozen input', () => {
    const P = createExamPlanner();
    const garbage = [undefined, null, 42, 'x', {}, [null, undefined, 42, 'x', [], {}]];
    for (const input of garbage) {
      expect(() => P.daysUntil(input, BEFORE_IST_MIDNIGHT)).not.toThrow();
      expect(() => P.classify(input)).not.toThrow();
      expect(() => P.nextExam(input, BEFORE_IST_MIDNIGHT)).not.toThrow();
      expect(() => P.sortUpcoming(input, BEFORE_IST_MIDNIGHT)).not.toThrow();
      expect(() => P.normalizeExams(input)).not.toThrow();
      expect(() => P.countdownLabel(input, BEFORE_IST_MIDNIGHT)).not.toThrow();
    }
    const frozen = Object.freeze([Object.freeze(exam('B', '2026-12-20')), Object.freeze(exam('A', '2026-12-15'))]);
    expect(P.sortUpcoming(frozen, BEFORE_IST_MIDNIGHT).map((e) => e.subject)).toEqual(['A', 'B']);
    expect(frozen[0].subject).toBe('B');
    expect(P.nextExam(frozen, BEFORE_IST_MIDNIGHT)).toEqual({ subject: 'A', date: '2026-12-15' });
  });
});

describe('daysUntil (IST calendar days)', () => {
  const P = createExamPlanner();
  it('uses the IST calendar day around midnight IST', () => {
    expect(P.daysUntil('2026-12-14', BEFORE_IST_MIDNIGHT)).toBe(0);
    expect(P.daysUntil('2026-12-15', BEFORE_IST_MIDNIGHT)).toBe(1);
    expect(P.daysUntil('2026-12-15', AT_IST_MIDNIGHT)).toBe(0);
    expect(P.daysUntil('2026-12-16', AT_IST_MIDNIGHT)).toBe(1);
    expect(P.daysUntil('2026-12-14', AT_IST_MIDNIGHT)).toBe(-1);
  });

  it('handles month/year/leap boundaries as calendar days', () => {
    const now = new Date('2028-02-28T12:00:00.000Z'); // IST Feb 28
    expect(P.daysUntil('2028-02-29', now)).toBe(1); // 2028 is a leap year
    expect(P.daysUntil('2028-03-01', now)).toBe(2);
    expect(P.daysUntil('2029-01-01', new Date('2028-12-31T12:00:00.000Z'))).toBe(1);
  });

  it('rejects non-calendar / malformed dates with null', () => {
    const invalid = ['2026-02-29', '2026-02-30', '2026-04-31', '2026-13-01', '2026-00-10',
      '2026-12-32', '2026-12-00', '', '   ', '2026/12/15', '15-12-2026', '2026-12-15T00:00:00Z',
      '2026-2-5', null, undefined, 42, {}, [], true];
    for (const value of invalid) {
      expect(P.isValidDateString(value)).toBe(false);
      expect(P.daysUntil(value, BEFORE_IST_MIDNIGHT)).toBeNull();
    }
    expect(P.isValidDateString('2028-02-29')).toBe(true);
    expect(P.isValidDateString(' 2026-12-15 ')).toBe(true);
    expect(P.daysUntil('2026-12-15', new Date('not-a-date'))).toBeNull();
    expect(P.daysUntil('2026-12-15', {})).toBeNull();
  });
});

describe('classify', () => {
  const P = createExamPlanner();
  it('maps day counts to today/tomorrow/this-week/later/past', () => {
    expect(P.classify(-5)).toBe('past');
    expect(P.classify(0)).toBe('today');
    expect(P.classify(1)).toBe('tomorrow');
    expect(P.classify(2)).toBe('this-week');
    expect(P.classify(7)).toBe('this-week');
    expect(P.classify(8)).toBe('later');
    expect(P.classify(365)).toBe('later');
  });

  it('also accepts a date string or exam object with a now reference', () => {
    expect(P.classify('2026-12-14', BEFORE_IST_MIDNIGHT)).toBe('today');
    expect(P.classify('2026-12-15', BEFORE_IST_MIDNIGHT)).toBe('tomorrow');
    expect(P.classify('2026-12-21', BEFORE_IST_MIDNIGHT)).toBe('this-week');
    expect(P.classify('2026-12-22', BEFORE_IST_MIDNIGHT)).toBe('later');
    expect(P.classify('2026-12-13', BEFORE_IST_MIDNIGHT)).toBe('past');
    expect(P.classify(exam('LDCE', '2026-12-14'), BEFORE_IST_MIDNIGHT)).toBe('today');
    expect(P.classify('2026-02-30', BEFORE_IST_MIDNIGHT)).toBeNull();
    expect(P.classify(undefined)).toBeNull();
    expect(P.classify(NaN)).toBeNull();
  });
});

describe('normalizeExams / dedupe / cap', () => {
  const P = createExamPlanner();
  it('trims and collapses subject whitespace, drops invalid entries', () => {
    expect(P.normalizeExams([
      exam('  LDCE  ', '2026-12-15'),
      exam('', '2026-12-15'),
      exam('   ', '2026-12-15'),
      exam('B', '2026-02-30'),
      exam('B', 'nope'),
      null, 'x', {},
      exam('A  B', '2026-12-16')
    ])).toEqual([
      { subject: 'LDCE', date: '2026-12-15' },
      { subject: 'A B', date: '2026-12-16' }
    ]);
  });

  it('dedupes by subject (case-insensitive, trimmed) + date, first copy wins', () => {
    expect(P.normalizeExams([
      exam('LDCE', '2026-12-15'),
      exam('ldce', '2026-12-15'),
      exam(' LDCE ', '2026-12-15'),
      exam('LDCE', '2026-12-16'), // different date kept
      exam('CSE', '2026-12-15') // different subject kept
    ])).toEqual([
      { subject: 'LDCE', date: '2026-12-15' },
      { subject: 'LDCE', date: '2026-12-16' },
      { subject: 'CSE', date: '2026-12-15' }
    ]);
  });

  it('caps at 20 exams', () => {
    const many = Array.from({ length: 25 }, (_, i) => exam(`S${i}`, '2026-12-15'));
    const normalized = P.normalizeExams(many);
    expect(normalized).toHaveLength(20);
    expect(normalized[19]).toEqual({ subject: 'S19', date: '2026-12-15' });
  });

  it('addExam/removeExam are pure', () => {
    const base = Object.freeze([Object.freeze(exam('A', '2026-12-15'))]);
    expect(P.addExam(base, exam('B', '2026-12-16'))).toEqual([
      { subject: 'A', date: '2026-12-15' }, { subject: 'B', date: '2026-12-16' }
    ]);
    expect(P.addExam(base, exam('a', '2026-12-15'))).toEqual([{ subject: 'A', date: '2026-12-15' }]);
    expect(P.addExam(base, exam('B', '2026-02-30'))).toEqual([{ subject: 'A', date: '2026-12-15' }]);
    expect(P.removeExam(base, 'A', '2026-12-15')).toEqual([]);
    expect(P.removeExam(base, 'A', '2026-12-16')).toEqual([{ subject: 'A', date: '2026-12-15' }]);
  });
});

describe('sortUpcoming / nextExam / countdownLabel', () => {
  const P = createExamPlanner();
  const exams = [
    exam('LaterSub', '2027-01-10'),
    exam('PastSub', '2026-12-13'),
    exam('Zebra', '2026-12-15'),
    exam('Alpha', '2026-12-15'),
    exam('TodaySub', '2026-12-14'),
    exam('LDCE', '2026-12-17')
  ];

  it('sorts upcoming by date then subject and drops past exams', () => {
    expect(P.sortUpcoming(exams, BEFORE_IST_MIDNIGHT)).toEqual([
      { subject: 'TodaySub', date: '2026-12-14' },
      { subject: 'Alpha', date: '2026-12-15' },
      { subject: 'Zebra', date: '2026-12-15' },
      { subject: 'LDCE', date: '2026-12-17' },
      { subject: 'LaterSub', date: '2027-01-10' }
    ]);
  });

  it('nextExam returns the nearest upcoming exam or null', () => {
    expect(P.nextExam(exams, BEFORE_IST_MIDNIGHT)).toEqual({ subject: 'TodaySub', date: '2026-12-14' });
    expect(P.nextExam([], BEFORE_IST_MIDNIGHT)).toBeNull();
    expect(P.nextExam([exam('Past', '2026-12-01')], BEFORE_IST_MIDNIGHT)).toBeNull();
    expect(P.nextExam(null, BEFORE_IST_MIDNIGHT)).toBeNull();
  });

  it('countdownLabel renders today/tomorrow/in-N-days, null when past/invalid', () => {
    expect(P.countdownLabel(exam('LDCE', '2026-12-14'), BEFORE_IST_MIDNIGHT)).toBe('LDCE today');
    expect(P.countdownLabel(exam('LDCE', '2026-12-15'), BEFORE_IST_MIDNIGHT)).toBe('LDCE tomorrow');
    expect(P.countdownLabel(exam('LDCE', '2026-12-17'), BEFORE_IST_MIDNIGHT)).toBe('LDCE in 3 days');
    expect(P.countdownLabel(exam('LDCE', '2026-12-13'), BEFORE_IST_MIDNIGHT)).toBeNull();
    expect(P.countdownLabel(exam('', '2026-12-17'), BEFORE_IST_MIDNIGHT)).toBeNull();
    expect(P.countdownLabel(exam('LDCE', '2026-02-30'), BEFORE_IST_MIDNIGHT)).toBeNull();
    expect(P.countdownLabel(null, BEFORE_IST_MIDNIGHT)).toBeNull();
  });
});

describe('storage helpers', () => {
  const P = createExamPlanner();
  it('round-trips normalized exams under iter_exam_dates', () => {
    const store = fakeStorage();
    const saved = P.saveExams([exam(' LDCE ', '2026-12-15'), exam('ldce', '2026-12-15'), exam('Bad', '2026-02-30')], store);
    expect(saved).toEqual([{ subject: 'LDCE', date: '2026-12-15' }]);
    expect(JSON.parse(store.map.get('iter_exam_dates'))).toEqual(saved);
    expect(P.loadExams(store)).toEqual(saved);
  });

  it('load returns [] for missing/corrupt/non-array/wrong-shaped data', () => {
    expect(P.loadExams(fakeStorage())).toEqual([]);
    expect(P.loadExams(fakeStorage({ iter_exam_dates: '{nope' }))).toEqual([]);
    expect(P.loadExams(fakeStorage({ iter_exam_dates: '{"a":1}' }))).toEqual([]);
    expect(P.loadExams(fakeStorage({ iter_exam_dates: '42' }))).toEqual([]);
    expect(P.loadExams(fakeStorage({ iter_exam_dates: JSON.stringify([exam('A', '2026-12-15'), exam('B', 'bad'), null]) })))
      .toEqual([{ subject: 'A', date: '2026-12-15' }]);
  });

  it('cap applies on save/load too', () => {
    const store = fakeStorage();
    const many = Array.from({ length: 25 }, (_, i) => exam(`S${i}`, '2026-12-15'));
    expect(P.saveExams(many, store)).toHaveLength(20);
    expect(P.loadExams(store)).toHaveLength(20);
  });

  it('throwing/unavailable storage is guarded: load [], save null', () => {
    const throwing = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('quota'); }
    };
    expect(() => P.loadExams(throwing)).not.toThrow();
    expect(P.loadExams(throwing)).toEqual([]);
    expect(() => P.saveExams([exam('A', '2026-12-15')], throwing)).not.toThrow();
    expect(P.saveExams([exam('A', '2026-12-15')], throwing)).toBeNull();
    expect(P.loadExams({})).toEqual([]);
  });
});
