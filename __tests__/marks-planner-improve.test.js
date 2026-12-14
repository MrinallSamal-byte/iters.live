/**
 * @jest-environment jsdom
 *
 * "What do I need?" end-sem planner (client/js/marks-planner.js).
 * Pure/offline only — no network, no AI key. Mirrors the study-tools
 * test structure (window global + fake-window factory + guarded
 * module.exports).
 *
 * The grade bands under test are the ones already on the student-marks
 * page (student-marks.js renderMarksTable/renderGradeChart: >=90 A+,
 * >=80 A, >=70 B+, >=60 B, else C) — there is no D/F or 35/40/50 band
 * there, so 35/40/50 all grade as C.
 */

const fs = require('fs');
const path = require('path');

const MarksPlanner = require('../client/js/marks-planner.js');

const sourcePath = path.join(__dirname, '..', 'client', 'js', 'marks-planner.js');
const moduleSource = fs.readFileSync(sourcePath, 'utf8');

function createMarksPlanner(fakeWindow = {}) {
  const factory = new Function(
    'window',
    `${moduleSource}\nreturn window.MarksPlanner;`
  );
  const api = factory(fakeWindow);
  return { MarksPlanner: api, fakeWindow };
}

describe('MarksPlanner surface (window global + module.exports)', () => {
  it('attaches the full API to window and exports the same object', () => {
    expect(() => require('../client/js/marks-planner.js')).not.toThrow();
    expect(window.MarksPlanner).toBeDefined();
    expect(window.marksPlanner).toBe(window.MarksPlanner);
    expect(MarksPlanner).toBe(window.MarksPlanner);
    ['gradeFromPercent', 'neededForGrade', 'bestWorstCase'].forEach((key) => {
      expect(typeof window.MarksPlanner[key]).toBe('function');
    });
  });

  it('loads against a bare fake window with no document/window globals (linkEncoding pattern)', () => {
    const fakeWindow = {};
    const { MarksPlanner: api } = createMarksPlanner(fakeWindow);
    expect(api).toBe(fakeWindow.MarksPlanner);
    expect(api.gradeFromPercent(85)).toBe('A');
  });

  it('exports the student-marks page grade bands exactly, frozen', () => {
    expect(MarksPlanner.GRADE_BANDS).toEqual([
      { grade: 'A+', minPercent: 90 },
      { grade: 'A', minPercent: 80 },
      { grade: 'B+', minPercent: 70 },
      { grade: 'B', minPercent: 60 },
      { grade: 'C', minPercent: 0 }
    ]);
    expect(Object.isFrozen(MarksPlanner.GRADE_BANDS)).toBe(true);
  });
});

describe('gradeFromPercent — page bands and boundaries', () => {
  it.each([
    [100, 'A+'],
    [90, 'A+'],
    [89.9, 'A'],
    [80, 'A'],
    [79.9, 'B+'],
    [70, 'B+'],
    [69.9, 'B'],
    [60, 'B'],
    // Below the B band the page has no further bands: 35/40/50 are C,
    // not a pass/fail split (student-marks.js else-branch).
    [59.9, 'C'],
    [50, 'C'],
    [40, 'C'],
    [35, 'C'],
    [0, 'C']
  ])('gradeFromPercent(%p) === %p', (percent, grade) => {
    expect(MarksPlanner.gradeFromPercent(percent)).toBe(grade);
  });

  it.each([null, undefined, NaN, Infinity, -Infinity, -1, -0.1, 100.1, '', '   ', 'abc', true, false, {}, [], () => {}])(
    'returns null for invalid %p',
    (value) => {
      expect(MarksPlanner.gradeFromPercent(value)).toBeNull();
    }
  );

  it('accepts numeric strings from form inputs', () => {
    expect(MarksPlanner.gradeFromPercent('85')).toBe('A');
    expect(MarksPlanner.gradeFromPercent(' 59.5 ')).toBe('C');
  });
});

describe('neededForGrade — achievable, borderline, impossible, secured', () => {
  it('achievable: 24/30 internal, 70 end-sem, target A needs 56.0', () => {
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 24, total: 30 },
      endSem: { total: 70 },
      target: 'A'
    });
    expect(result.neededMarks).toBe(56);
    expect(result.feasible).toBe(true);
    expect(result.maxPossiblePercent).toBe(94);
    expect(result.status).toBe('achievable');
    expect(result.targetPercent).toBe(80);
    expect(result.targetGrade).toBe('A');
    expect(result.message).toContain('56.0 of 70');
    expect(result.message).toContain('80% for grade A');
  });

  it('borderline: needing over 80% of the end-sem paper', () => {
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 20, total: 30 },
      endSem: { total: 70 },
      target: 'A'
    });
    expect(result.neededMarks).toBe(60);
    expect(result.feasible).toBe(true);
    expect(result.status).toBe('borderline');
    expect(result.message).toContain('60.0 of 70');
    expect(result.message).toContain('borderline');
  });

  it('needs exactly the full end-sem paper: feasible but borderline', () => {
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 20, total: 30 },
      endSem: { total: 70 },
      targetPercent: 90
    });
    expect(result.neededMarks).toBe(70);
    expect(result.feasible).toBe(true);
    expect(result.status).toBe('borderline');
    expect(result.maxPossiblePercent).toBe(90);
  });

  it('impossible: needed marks exceed the end-sem total', () => {
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 10, total: 30 },
      endSem: { total: 70 },
      target: 'A+'
    });
    expect(result.neededMarks).toBe(80);
    expect(result.neededMarks).toBeGreaterThan(70);
    expect(result.feasible).toBe(false);
    expect(result.status).toBe('impossible');
    expect(result.maxPossiblePercent).toBe(80);
    expect(result.message).toContain('Not possible');
    expect(result.message).toContain('80.0 marks');
  });

  it('already secured: neededMarks 0 when internal alone meets the target', () => {
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 27, total: 30 },
      endSem: { total: 10 },
      target: 'B'
    });
    expect(result.neededMarks).toBe(0);
    expect(result.feasible).toBe(true);
    expect(result.status).toBe('achievable');
    expect(result.message).toContain('Already secured');
    expect(result.message).toContain('No end-sem marks needed');
  });

  it('exactly secured at the boundary also needs 0', () => {
    // 24 of a 100 grand total is exactly the 24% target.
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 24, total: 30 },
      endSem: { total: 70 },
      targetPercent: 24
    });
    expect(result.neededMarks).toBe(0);
    expect(result.status).toBe('achievable');
  });

  it('target C (page catch-all band) needs nothing', () => {
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 0, total: 30 },
      endSem: { total: 70 },
      target: 'C'
    });
    expect(result.neededMarks).toBe(0);
    expect(result.targetPercent).toBe(0);
    expect(result.targetGrade).toBe('C');
    expect(result.status).toBe('achievable');
  });

  it('custom targetPercent works and reports targetGrade null', () => {
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 24, total: 30 },
      endSem: { total: 70 },
      targetPercent: 75
    });
    expect(result.neededMarks).toBe(51);
    expect(result.targetPercent).toBe(75);
    expect(result.targetGrade).toBeNull();
    expect(result.message).toContain('51.0 of 70');
  });

  it('targetPercent takes precedence over target when both are given', () => {
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 24, total: 30 },
      endSem: { total: 70 },
      target: 'B',
      targetPercent: 80
    });
    expect(result.neededMarks).toBe(56);
    expect(result.targetGrade).toBeNull();
  });

  it('grade targets are case/space-insensitive', () => {
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 24, total: 30 },
      endSem: { total: 70 },
      target: 'a +'
    });
    expect(result.targetGrade).toBe('A+');
    expect(result.targetPercent).toBe(90);
  });

  it('accepts the flat alias fields and numeric strings', () => {
    expect(MarksPlanner.neededForGrade({
      internalObtained: 24, internalTotal: 30, endSemTotal: 70, targetTotal: 80
    }).neededMarks).toBe(56);

    expect(MarksPlanner.neededForGrade({
      internal: { obtained: '24', total: '30' },
      endSem: { total: '70' },
      target: 'A'
    }).neededMarks).toBe(56);
  });
});

describe('neededForGrade — 1-decimal ceil (marks convention)', () => {
  it('ceils 33.34 up to 33.4', () => {
    // 60% of 100 grand total minus 26.66 internal = 33.34 raw.
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 26.66, total: 30 },
      endSem: { total: 70 },
      target: 'B'
    });
    expect(result.neededMarks).toBe(33.4);
    expect(result.message).toContain('33.4 of 70');
  });

  it('keeps an exact tenth at 33.3 despite float noise (33.300000000000004)', () => {
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 26.7, total: 30 },
      endSem: { total: 70 },
      target: 'B'
    });
    expect(result.neededMarks).toBe(33.3);
  });

  it('rounds max/min percents to 1 decimal', () => {
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 10, total: 30 },
      endSem: { total: 60 },
      target: 'B'
    });
    // Grand total 90: max (10+60)/90 = 77.777...%, min 10/90 = 11.111...%.
    expect(result.maxPossiblePercent).toBe(77.8);
    expect(result.minimumPercent).toBe(11.1);
    expect(result.grandTotal).toBe(90);
  });
});

describe('neededForGrade — invalid inputs', () => {
  const invalidInputs = [
    null,
    undefined,
    42,
    'marks',
    [],
    {},
    { internal: { obtained: 24, total: 30 }, endSem: { total: 70 } }, // no target
    { internal: { obtained: 31, total: 30 }, endSem: { total: 70 }, target: 'A' }, // obtained > total
    { internal: { obtained: -1, total: 30 }, endSem: { total: 70 }, target: 'A' },
    { internal: { obtained: 24, total: 0 }, endSem: { total: 70 }, target: 'A' },
    { internal: { obtained: 24, total: -30 }, endSem: { total: 70 }, target: 'A' },
    { internal: { obtained: 24, total: 30 }, endSem: { total: 0 }, target: 'A' },
    { internal: { obtained: 24, total: 30 }, target: 'A' }, // no endSem
    { internal: { obtained: '', total: 30 }, endSem: { total: 70 }, target: 'A' },
    { internal: { obtained: NaN, total: 30 }, endSem: { total: 70 }, target: 'A' },
    { internal: { obtained: Infinity, total: 30 }, endSem: { total: 70 }, target: 'A' },
    { internal: { obtained: true, total: 30 }, endSem: { total: 70 }, target: 'A' },
    { internal: { obtained: 24, total: 30 }, endSem: { total: 70 }, target: 'D' }, // no D band on the page
    { internal: { obtained: 24, total: 30 }, endSem: { total: 70 }, target: '' },
    { internal: { obtained: 24, total: 30 }, endSem: { total: 70 }, targetPercent: 0 },
    { internal: { obtained: 24, total: 30 }, endSem: { total: 70 }, targetPercent: 101 },
    { internal: { obtained: 24, total: 30 }, endSem: { total: 70 }, targetPercent: -5 },
    { internal: { obtained: 24, total: 30 }, endSem: { total: 70 }, targetPercent: 'x' }
  ];

  it.each(invalidInputs.map((input) => [input]))('returns an invalid result for %p', (input) => {
    const result = MarksPlanner.neededForGrade(input);
    expect(result.neededMarks).toBeNull();
    expect(result.feasible).toBe(false);
    expect(result.maxPossiblePercent).toBeNull();
    expect(result.status).toBe('invalid');
    expect(typeof result.message).toBe('string');
    expect(result.message.length).toBeGreaterThan(0);
  });

  it('treats full internal marks (obtained === total) as valid', () => {
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: 30, total: 30 },
      endSem: { total: 70 },
      target: 'A'
    });
    expect(result.neededMarks).toBe(50);
    expect(result.status).toBe('achievable');
  });

  it('never echoes hostile input as markup in messages', () => {
    const result = MarksPlanner.neededForGrade({
      internal: { obtained: '<script>alert(1)</script>', total: 30 },
      endSem: { total: 70 },
      target: '<img src=x onerror=alert(1)>'
    });
    expect(result.status).toBe('invalid');
    expect(result.message).not.toContain('<script');
    expect(result.message).not.toContain('<img');
    expect(result.message).not.toContain('onerror');
  });
});

describe('bestWorstCase — range from 0 to full end-sem marks', () => {
  it('24/30 internal + 70 end-sem: worst 24% (C), best 94% (A+)', () => {
    const range = MarksPlanner.bestWorstCase({
      internal: { obtained: 24, total: 30 },
      endSem: { total: 70 }
    });
    expect(range).toEqual({
      worstMarks: 24,
      bestMarks: 94,
      grandTotal: 100,
      worstPercent: 24,
      bestPercent: 94,
      worstGrade: 'C',
      bestGrade: 'A+'
    });
  });

  it('accepts flat aliases and rounds percents to 1 decimal', () => {
    const range = MarksPlanner.bestWorstCase({
      internalObtained: 10, internalTotal: 30, endSemTotal: 60
    });
    expect(range.worstPercent).toBe(11.1);
    expect(range.bestPercent).toBe(77.8);
    expect(range.worstGrade).toBe('C');
    expect(range.bestGrade).toBe('B+');
    expect(range.grandTotal).toBe(90);
  });

  it.each([
    null,
    undefined,
    {},
    [],
    { internal: { obtained: 31, total: 30 }, endSem: { total: 70 } },
    { internal: { obtained: -1, total: 30 }, endSem: { total: 70 } },
    { internal: { obtained: 24, total: 0 }, endSem: { total: 70 } },
    { internal: { obtained: 24, total: 30 }, endSem: { total: 0 } },
    { internal: { obtained: 24, total: 30 } },
    { internal: { obtained: 'x', total: 30 }, endSem: { total: 70 } }
  ])('returns null for invalid %p', (input) => {
    expect(MarksPlanner.bestWorstCase(input)).toBeNull();
  });
});

describe('student-marks page wiring (static source checks)', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'client', 'dashboard', 'student-marks.html'), 'utf8'
  );
  const pageJs = fs.readFileSync(
    path.join(__dirname, '..', 'client', 'js', 'pages', 'student-marks.js'), 'utf8'
  );

  it('loads marks-planner.js before student-marks.js', () => {
    const plannerAt = html.indexOf('/js/marks-planner.js');
    const pageAt = html.indexOf('/js/pages/student-marks.js');
    expect(plannerAt).toBeGreaterThan(-1);
    expect(pageAt).toBeGreaterThan(plannerAt);
  });

  it('renders a collapsible planner panel with labelled inputs and a live region', () => {
    expect(html).toContain('id="marksPlannerPanel"');
    expect(html).toContain('<details');
    expect(html).toContain('<summary');
    expect(html).toContain('End-sem planner');
    expect(html).toContain('for="marksPlannerInternalObtained"');
    expect(html).toContain('for="marksPlannerInternalTotal"');
    expect(html).toContain('for="marksPlannerEndSemTotal"');
    expect(html).toContain('for="marksPlannerTarget"');
    expect(html).toContain('id="marksPlannerResult"');
    expect(html).toContain('aria-live="polite"');
    // Target options carry the page grade bands.
    expect(html).toContain('value="A+"');
    expect(html).toContain('value="C"');
  });

  it('wires the planner with textContent only and persists nothing', () => {
    expect(pageJs).toContain('initMarksPlanner');
    expect(pageJs).toContain('window.MarksPlanner');
    expect(pageJs).toContain('neededForGrade');
    expect(pageJs).toContain('bestWorstCase');
    expect(pageJs).toContain('.textContent');
    // The planner must stay in-memory: its section references no storage.
    const plannerSection = pageJs.slice(
      pageJs.indexOf('function initMarksPlanner'),
      pageJs.indexOf('function setCgpaPlannerDefault')
    );
    expect(plannerSection).toContain('.textContent');
    expect(plannerSection).not.toContain('innerHTML');
    expect(plannerSection).not.toContain('localStorage');
    expect(plannerSection).not.toContain('sessionStorage');
    expect(plannerSection).not.toContain('APP.API');
  });

  it('hides the panel when the util is absent (hidden-safe)', () => {
    const plannerSection = pageJs.slice(
      pageJs.indexOf('function initMarksPlanner'),
      pageJs.indexOf('function setCgpaPlannerDefault')
    );
    expect(plannerSection).toContain('panel.hidden = true');
  });
});
