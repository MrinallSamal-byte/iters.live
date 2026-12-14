/** @jest-environment node */

// Pure service: no mocks, no I/O, no AI key needed.

const {
  DEFAULT_TARGET_PERCENT,
  EPSILON,
  planAttendance,
  planForSubject,
  summarizeSubjects
} = require('../services/attendance-planner.service');

// Exact-decimal oracle for the sweep below: is a/h at or above the
// decimal target (given as a string like '75.5')? BigInt cross-mult.
function meetsExactDecimal(attended, held, targetDecimal) {
  if (held === 0) return false;
  const [intPart, fracPart = ''] = targetDecimal.split('.');
  const targetNum = BigInt(intPart + fracPart || '0');
  const ratioDen = (10n ** BigInt(fracPart.length)) * 100n;
  return (BigInt(attended) * ratioDen) >= (targetNum * BigInt(held));
}

describe('attendance-planner.service', () => {
  describe('planAttendance: at/above target', () => {
    test('defaults to a 75% target', () => {
      expect(DEFAULT_TARGET_PERCENT).toBe(75);
      expect(EPSILON).toBe(1e-9);
      const plan = planAttendance({ attended: 9, held: 10 });
      expect(plan.targetPercent).toBe(75);
      expect(plan.percent).toBe(90);
      expect(plan.neededToAttend).toBe(0);
      expect(plan.skippable).toBe(2);
      expect(plan.meetsTarget).toBe(true);
      expect(plan.belowTarget).toBe(false);
      expect(plan.status).toBe('at-or-above-target');
    });

    test('exact target: nothing needed, nothing skippable (skippable = 0)', () => {
      const plan = planAttendance({ attended: 3, held: 4 }, 75);
      expect(plan).toMatchObject({
        percent: 75,
        neededToAttend: 0,
        skippable: 0,
        meetsTarget: true,
        belowTarget: false,
        status: 'at-or-above-target'
      });
    });

    test('exact 80% and 85% boundaries agree with the client bunk math', () => {
      // Client comment (student-attendance.js): at 80%/85% targets float
      // error alone inflates recoverNeeded by one without the epsilon.
      expect(planAttendance({ attended: 8, held: 10 }, 80)).toMatchObject({
        percent: 80, neededToAttend: 0, skippable: 0, meetsTarget: true
      });
      expect(planAttendance({ attended: 17, held: 20 }, 85)).toMatchObject({
        percent: 85, neededToAttend: 0, skippable: 0, meetsTarget: true
      });
      expect(planAttendance({ attended: 4, held: 5 }, 80).neededToAttend).toBe(0);
    });

    test('one class of headroom is skippable, the class after that is not', () => {
      // 76/100 at 75%: missing 1 leaves 76/101 = 75.25% (ok),
      // missing 2 leaves 76/102 = 74.51% (below).
      const plan = planAttendance({ attended: 76, held: 100 }, 75);
      expect(plan.skippable).toBe(1);
      expect(plan.neededToAttend).toBe(0);
    });

    test('options-object targets ({ targetPercent } / { threshold })', () => {
      expect(planAttendance({ attended: 0, held: 1 }, { targetPercent: 80 }).neededToAttend).toBe(4);
      expect(planAttendance({ attended: 4, held: 5 }, { threshold: 85 })).toMatchObject({
        percent: 80, belowTarget: true, neededToAttend: 2, skippable: 0
      });
      // An empty options object falls back to the default target.
      expect(planAttendance({ attended: 3, held: 4 }, {}).targetPercent).toBe(75);
    });
  });

  describe('planAttendance: below target', () => {
    test('needed classes close the deficit exactly (6/10 at 75% needs 6)', () => {
      // deficit = 0.75*10 - 6 = 1.5; each attended class closes 0.25 -> 6.
      // Same expectation as the server bunk-plan route test.
      const plan = planAttendance({ attended: 6, held: 10 }, 75);
      expect(plan).toMatchObject({
        percent: 60,
        neededToAttend: 6,
        skippable: 0,
        meetsTarget: false,
        belowTarget: true,
        status: 'below-target'
      });
      expect(plan.percentExact).toBeCloseTo(60, 10);
    });

    test('the documented 80% float case: 0/1 needs 4, not 5', () => {
      const plan = planAttendance({ attended: 0, held: 1 }, 80);
      expect(plan.neededToAttend).toBe(4);
      expect(plan.skippable).toBe(0);
    });

    test('recovery lands exactly on the target', () => {
      // 74/100 at 75%: deficit 1 / 0.25 = 4, and 78/104 is exactly 75%.
      expect(planAttendance({ attended: 74, held: 100 }, 75).neededToAttend).toBe(4);
      // 1/3 at 75% needs 5, and 6/8 is exactly 75%.
      const plan = planAttendance({ attended: 1, held: 3 }, 75);
      expect(plan.percent).toBe(33.33);
      expect(plan.percentExact).toBeCloseTo(33.333333333333336, 10);
      expect(plan.neededToAttend).toBe(5);
    });

    test('neededToAttend / skippable satisfy their invariants', () => {
      const cases = [
        [6, 10, 75], [9, 10, 75], [3, 4, 75], [0, 1, 80],
        [8, 10, 80], [17, 20, 85], [74, 100, 75], [1, 3, 75], [76, 100, 75]
      ];
      cases.forEach(([attended, held, target]) => {
        const plan = planAttendance({ attended, held }, target);
        const { neededToAttend, skippable } = plan;

        if (neededToAttend > 0) {
          const reached = ((attended + neededToAttend) / (held + neededToAttend)) * 100;
          expect(reached).toBeGreaterThanOrEqual(target - 1e-9);
          const oneShort = ((attended + neededToAttend - 1) / (held + neededToAttend - 1)) * 100;
          expect(oneShort).toBeLessThan(target);
        }

        if (plan.meetsTarget) {
          const afterSkips = (attended / (held + skippable)) * 100;
          expect(afterSkips).toBeGreaterThanOrEqual(target - 1e-9);
          const oneTooMany = (attended / (held + skippable + 1)) * 100;
          expect(oneTooMany).toBeLessThan(target);
        } else {
          expect(skippable).toBe(0);
        }
      });
    });

    test('bunk-plan vocabulary aliases mirror the canonical fields', () => {
      const below = planAttendance({ attended: 6, held: 10 }, 75);
      expect(below.canMiss).toBe(below.skippable);
      expect(below.recoverNeeded).toBe(below.neededToAttend);
      const above = planAttendance({ attended: 9, held: 10 }, 75);
      expect(above.canMiss).toBe(2);
      expect(above.recoverNeeded).toBe(0);
    });
  });

  describe('planAttendance: edges that are not errors', () => {
    test('held = 0: no classes yet, next attended class reaches any target', () => {
      expect(planAttendance({ attended: 0, held: 0 }, 75)).toMatchObject({
        percent: 0,
        percentExact: null,
        meetsTarget: false,
        belowTarget: false,
        status: 'no-classes-held',
        neededToAttend: 1,
        skippable: 0,
        canMiss: 0,
        recoverNeeded: 1
      });
      expect(planAttendance({ attended: 0, held: 0 }, 100).neededToAttend).toBe(1);
    });

    test('100% target: perfect record meets it, any miss is unrecoverable (null)', () => {
      expect(planAttendance({ attended: 10, held: 10 }, 100)).toMatchObject({
        percent: 100, neededToAttend: 0, recoverNeeded: 0, skippable: 0, meetsTarget: true
      });
      const missed = planAttendance({ attended: 9, held: 10 }, 100);
      expect(missed).toMatchObject({
        percent: 90, neededToAttend: null, recoverNeeded: null,
        skippable: 0, meetsTarget: false, status: 'below-target'
      });
    });
  });

  describe('planAttendance: exact-decimal float traps (deep parity sweep)', () => {
    test('99.9% systematic trap: 0/10 needs 9990, not 9991', () => {
      // Float formula: q = 9.99.../0.000999... lands 1.1e-9 above the
      // exact integer 9990 once held >= 10, above the old 1e-9 epsilon.
      expect(planAttendance({ attended: 0, held: 10 }, 99.9).neededToAttend).toBe(9990);
      expect(planAttendance({ attended: 0, held: 100 }, 99.9).neededToAttend).toBe(99900);
      // At 99.9% with a = 0 the exact quotient is always 999 * held.
      for (let held = 1; held <= 50; held += 1) {
        expect(planAttendance({ attended: 0, held }, 99.9).neededToAttend).toBe(999 * held);
      }
      // One short of 9990 is 9989/9999 < 99.9%; 9990/10000 is exactly 99.9%.
      expect(meetsExactDecimal(9989, 9999, '99.9')).toBe(false);
      expect(meetsExactDecimal(9990, 10000, '99.9')).toBe(true);
    });

    test('large held counts: recovery landing exactly on target is not inflated', () => {
      // Each (a+n)/(h+n) below is exactly the target; n-1 is below it.
      const cases = [
        [1684174, 1871306, 90, 14],
        [302124, 303646, 99.5, 754],
        [204358, 206427, 99, 473]
      ];
      cases.forEach(([attended, held, target, needed]) => {
        const plan = planAttendance({ attended, held }, target);
        expect(plan.neededToAttend).toBe(needed);
        expect(plan.recoverNeeded).toBe(needed);
        expect(meetsExactDecimal(attended + needed, held + needed, String(target))).toBe(true);
        expect(meetsExactDecimal(attended + needed - 1, held + needed - 1, String(target))).toBe(false);
      });
    });

    test('fractional targets are exact decimals (75.5%)', () => {
      // 151/200 is exactly 75.5%: meets, nothing skippable.
      expect(planAttendance({ attended: 151, held: 200 }, 75.5)).toMatchObject({
        percent: 75.5, meetsTarget: true, neededToAttend: 0, skippable: 0
      });
      // 150/200 (75%) needs 5: 155/205 >= 75.5% but 154/204 < 75.5%.
      expect(planAttendance({ attended: 150, held: 200 }, 75.5).neededToAttend).toBe(5);
      // 114/151 = 75.496...% rounds to a displayed 75.5 but is below target.
      const rounded = planAttendance({ attended: 114, held: 151 }, 75.5);
      expect(rounded.percent).toBe(75.5);
      expect(rounded).toMatchObject({ belowTarget: true, neededToAttend: 1, skippable: 0 });
    });

    test('planner domain includes targets below 1% (routes may reject/clamp them)', () => {
      expect(planAttendance({ attended: 1, held: 200 }, 0.5)).toMatchObject({
        meetsTarget: true, neededToAttend: 0, skippable: 0
      });
      expect(planAttendance({ attended: 1, held: 1 }, 0.5).skippable).toBe(199);
      // Exponent-form targets (String(1e-7) === '1e-7') parse exactly:
      // a 1e-7% target is a 1e-9 ratio, met exactly by 1/1000000000.
      const tiny = planAttendance({ attended: 1, held: 1000000000 }, 1e-7);
      expect(tiny.meetsTarget).toBe(true);
      expect(tiny.neededToAttend).toBe(0);
      expect(planAttendance({ attended: 0, held: 1000000 }, 1e-7).neededToAttend).toBe(1);
    });

    test('retained 1e-9 tolerance: float-computed long targets behave as before', () => {
      // 200/3 as a double is 66.66666666666667; 2/3 still counts as meeting
      // it (exact deficit is ~1e-15 classes, far inside the tolerance).
      expect(planAttendance({ attended: 2, held: 3 }, 66.66666666666667).meetsTarget).toBe(true);
      expect(planAttendance({ attended: 1, held: 3 }, 66.66666666666667).neededToAttend).toBe(3);
    });

    test('MAX_SAFE_INTEGER-scale counts: finite percent, BigInt-exact needed/skippable', () => {
      const MAX = Number.MAX_SAFE_INTEGER;
      // Perfect record at 75%: percent 100; skippable = floor(MAX / 3)
      // (MAX / (MAX + s) >= 3/4 iff s <= MAX / 3), exact in BigInt.
      const perfect = planAttendance({ attended: MAX, held: MAX }, 75);
      expect(perfect.percent).toBe(100);
      expect(perfect.percentExact).toBe(100);
      expect(perfect).toMatchObject({ meetsTarget: true, neededToAttend: 0 });
      expect(perfect.skippable).toBe(Number(BigInt(MAX) / 3n));
      expect(Number.isFinite(perfect.skippable)).toBe(true);

      // Nothing attended at 75%: needed = 3 * MAX exactly in BigInt
      // (each attended class closes 1/4 of the deficit), converted to
      // the nearest double — finite, never Infinity (JSON null).
      const none = planAttendance({ attended: 0, held: MAX }, 75);
      expect(none.percent).toBe(0);
      expect(none.neededToAttend).toBe(Number(3n * BigInt(MAX)));
      expect(Number.isFinite(none.neededToAttend)).toBe(true);
      expect(none.skippable).toBe(0);

      // 99.9% trap at scale: needed is 999 * MAX (see the 0/10 case).
      const trap = planAttendance({ attended: 0, held: MAX }, 99.9);
      expect(trap.neededToAttend).toBe(Number(999n * BigInt(MAX)));
      expect(Number.isFinite(trap.neededToAttend)).toBe(true);

      // BigInt percent rounding at scale, no float overflow:
      // (MAX - 1) / 2 / MAX = 49.999...% rounds to 50, and
      // (MAX - 1) / MAX rounds to 100.
      expect(planAttendance({ attended: (MAX - 1) / 2, held: MAX }, 75).percent).toBe(50);
      expect(planAttendance({ attended: MAX - 1, held: MAX }, 75).percent).toBe(100);
    });

    test('counts above MAX_SAFE_INTEGER throw TypeError (never Infinity/null)', () => {
      const MAX = Number.MAX_SAFE_INTEGER;
      // The former ~1e308 case returned finite-looking percent but
      // Infinity derived counts; it is now out of domain entirely.
      expect(() => planAttendance({ attended: 1e308, held: 1e308 }, 75))
        .toThrow(TypeError);
      expect(() => planAttendance({ attended: 1e308, held: 1e308 }, 75))
        .toThrow(/safe integers >= 0/);
      expect(() => planAttendance({ attended: MAX + 1, held: MAX + 1 }, 75))
        .toThrow(TypeError);
      expect(() => planAttendance({ attended: 0, held: 2 ** 53 }, 75))
        .toThrow(/MAX_SAFE_INTEGER/);
      // The unrecoverable null remains only for a miss inside the domain.
      expect(planAttendance({ attended: MAX - 1, held: MAX }, 100).neededToAttend).toBeNull();
    });

    test('subnormal target: skippable clamps to finite MAX_VALUE, never Infinity', () => {
      // Exact skippable for 1/1 at 5e-324% is ~2e325, beyond doubles;
      // the planner clamps to Number.MAX_VALUE instead of Infinity
      // (which JSON-serializes to null).
      const plan = planAttendance({ attended: 1, held: 1 }, 5e-324);
      expect(plan.skippable).toBe(Number.MAX_VALUE);
      expect(plan.canMiss).toBe(Number.MAX_VALUE);
      expect(Number.isFinite(plan.skippable)).toBe(true);
      expect(JSON.parse(JSON.stringify(plan.skippable))).toBe(plan.skippable);
    });

    test('brute-force invariants vs exact decimal oracle (held 0..60)', () => {
      const targets = ['33.33', '75', '75.5', '80', '85', '99.9', '100'];
      targets.forEach((targetText) => {
        const target = Number(targetText);
        for (let held = 0; held <= 60; held += 1) {
          for (let attended = 0; attended <= held; attended += 1) {
            const plan = planAttendance({ attended, held }, target);
            expect(plan.canMiss).toBe(plan.skippable);
            expect(plan.recoverNeeded).toBe(plan.neededToAttend);
            if (held === 0) {
              expect(plan).toMatchObject({
                status: 'no-classes-held', neededToAttend: 1, skippable: 0, belowTarget: false
              });
            } else if (plan.meetsTarget) {
              expect(plan.neededToAttend).toBe(0);
              expect(meetsExactDecimal(attended, held + plan.skippable, targetText)).toBe(true);
              expect(meetsExactDecimal(attended, held + plan.skippable + 1, targetText)).toBe(false);
            } else {
              expect(plan.skippable).toBe(0);
              expect(plan.meetsTarget).toBe(meetsExactDecimal(attended, held, targetText));
              if (plan.neededToAttend !== null) {
                const n = plan.neededToAttend;
                expect(meetsExactDecimal(attended + n, held + n, targetText)).toBe(true);
                if (held + n - 1 > 0) {
                  expect(meetsExactDecimal(attended + n - 1, held + n - 1, targetText)).toBe(false);
                }
              } else {
                // null is only for an unrecoverable 100% miss.
                expect(target).toBe(100);
              }
            }
          }
        }
      });
    });
  });

  describe('accepted input shapes', () => {
    test('summary-row aliases present_count/total_classes and attended/total', () => {
      expect(planAttendance({ present_count: 6, total_classes: 10 }, 75).neededToAttend).toBe(6);
      expect(planAttendance({ attended: 9, total: 10 }, 75).skippable).toBe(2);
      // Canonical keys win when both shapes are present.
      expect(planAttendance(
        { attended: 9, held: 10, present_count: 0, total_classes: 99 },
        75
      ).percent).toBe(90);
    });

    test('planForSubject preserves identity and recomputes percent from counts', () => {
      // The stored percentage (0 here) is ignored, as in the bunk-plan route.
      const plan = planForSubject({
        subject: 'Maths', subject_code: 'MA101', present_count: 3, total_classes: 4, percentage: 0
      }, 75);
      expect(plan).toMatchObject({
        subject: 'Maths', subjectCode: 'MA101', attended: 3, held: 4,
        percent: 75, neededToAttend: 0, skippable: 0
      });
      expect(planForSubject({ attended: 1, held: 2 }, 75)).toMatchObject({
        subject: 'Unknown', subjectCode: null
      });
    });
  });

  describe('summarizeSubjects', () => {
    test('per-subject plans, overall plan over the sums, and counts', () => {
      const summary = summarizeSubjects([
        { subject: 'Maths', subject_code: 'MA101', attended: 9, held: 10 },
        { subject: 'Physics', present_count: 6, total_classes: 10 },
        { subject: 'Chemistry', subject_code: 'CH101', attended: 0, held: 0 },
        { present_count: 3, total_classes: 4 }
      ], 75);

      expect(summary.targetPercent).toBe(75);
      expect(summary.subjects.map((item) => item.subject))
        .toEqual(['Maths', 'Physics', 'Chemistry', 'Unknown']);
      expect(summary.subjects[0]).toMatchObject({ subjectCode: 'MA101', skippable: 2 });
      expect(summary.subjects[1]).toMatchObject({ neededToAttend: 6, belowTarget: true });
      expect(summary.subjects[2]).toMatchObject({ status: 'no-classes-held', neededToAttend: 1 });
      expect(summary.subjects[3]).toMatchObject({ subjectCode: null, percent: 75, meetsTarget: true });

      // 18/24 summed counts sit exactly on the 75% target.
      expect(summary.overall).toMatchObject({
        attended: 18, held: 24, percent: 75, neededToAttend: 0, skippable: 0, meetsTarget: true
      });
      expect(summary.counts).toEqual({
        subjectCount: 4,
        belowTargetCount: 1,
        atOrAboveTargetCount: 2,
        noClassesHeldCount: 1
      });
    });

    test('empty array is valid and yields the held = 0 overall plan', () => {
      const summary = summarizeSubjects([], 80);
      expect(summary.subjects).toEqual([]);
      expect(summary.overall).toMatchObject({
        attended: 0, held: 0, status: 'no-classes-held', neededToAttend: 1
      });
      expect(summary.counts).toEqual({
        subjectCount: 0,
        belowTargetCount: 0,
        atOrAboveTargetCount: 0,
        noClassesHeldCount: 0
      });
    });

    test('overall sums above MAX_SAFE_INTEGER throw TypeError', () => {
      const MAX = Number.MAX_SAFE_INTEGER;
      // Each row is individually in-domain; the summed overall counts
      // (2 * MAX) are not, so they must not be planned from a lossy sum.
      const overflowing = () => summarizeSubjects([
        { attended: MAX, held: MAX },
        { attended: MAX, held: MAX }
      ], 75);
      expect(overflowing).toThrow(TypeError);
      expect(overflowing).toThrow(/overall counts exceed/);
    });

    test('defaults to 75% and honours an explicit target', () => {
      expect(summarizeSubjects([{ attended: 8, held: 10 }]).overall.targetPercent).toBe(75);
      expect(
        summarizeSubjects([{ attended: 8, held: 10 }], 80).overall.meetsTarget
      ).toBe(true);
    });
  });

  describe('purity', () => {
    test('inputs are not mutated and results are fresh objects', () => {
      const input = Object.freeze({ attended: 6, held: 10 });
      const first = planAttendance(input, 75);
      const second = planAttendance(input, 75);
      expect(input).toEqual({ attended: 6, held: 10 });
      expect(first).toEqual(second);
      expect(first).not.toBe(second);

      const rows = Object.freeze([
        Object.freeze({ subject: 'Maths', attended: 9, held: 10 })
      ]);
      const a = summarizeSubjects(rows, 75);
      const b = summarizeSubjects(rows, 75);
      expect(rows).toEqual([{ subject: 'Maths', attended: 9, held: 10 }]);
      expect(a).toEqual(b);
      expect(a.subjects).not.toBe(b.subjects);
      expect(a.subjects[0]).not.toBe(b.subjects[0]);
    });
  });

  describe('invalid input throws TypeError (the one error policy)', () => {
    const cases = [
      ['null input', () => planAttendance(null), /input must be an object/],
      ['undefined input', () => planAttendance(undefined), /input must be an object/],
      ['array input', () => planAttendance([{ attended: 1, held: 2 }]), /input must be an object/],
      ['string input', () => planAttendance('3/4'), /input must be an object/],
      ['missing counts', () => planAttendance({}), /integers >= 0/],
      ['missing held', () => planAttendance({ attended: 1 }), /integers >= 0/],
      ['missing attended', () => planAttendance({ held: 2 }), /integers >= 0/],
      ['negative attended', () => planAttendance({ attended: -1, held: 2 }), /integers >= 0/],
      ['negative held', () => planAttendance({ attended: 1, held: -2 }), /integers >= 0/],
      ['fractional attended', () => planAttendance({ attended: 1.5, held: 2 }), /integers >= 0/],
      ['NaN attended', () => planAttendance({ attended: NaN, held: 2 }), /integers >= 0/],
      ['infinite held', () => planAttendance({ attended: 1, held: Infinity }), /integers >= 0/],
      ['string attended', () => planAttendance({ attended: '1', held: 2 }), /integers >= 0/],
      ['boolean attended', () => planAttendance({ attended: true, held: 2 }), /integers >= 0/],
      ['attended exceeds held', () => planAttendance({ attended: 3, held: 2 }), /cannot exceed/],
      ['zero target', () => planAttendance({ attended: 1, held: 2 }, 0), /targetPercent must be/],
      ['negative target', () => planAttendance({ attended: 1, held: 2 }, -5), /targetPercent must be/],
      ['target over 100', () => planAttendance({ attended: 1, held: 2 }, 101), /targetPercent must be/],
      ['NaN target', () => planAttendance({ attended: 1, held: 2 }, NaN), /targetPercent must be/],
      ['infinite target', () => planAttendance({ attended: 1, held: 2 }, Infinity), /targetPercent must be/],
      ['string target', () => planAttendance({ attended: 1, held: 2 }, '75'), /targetPercent must be/],
      ['null target', () => planAttendance({ attended: 1, held: 2 }, null), /targetPercent must be/],
      ['null subject', () => planForSubject(null), /subject must be an object/],
      ['non-array subjects', () => summarizeSubjects('nope'), /subjects must be an array/],
      ['null subjects', () => summarizeSubjects(null), /subjects must be an array/],
      [
        'invalid first subject',
        () => summarizeSubjects([{ attended: 3, held: 2 }]),
        /subjects\[0\] is invalid: .*cannot exceed/
      ],
      [
        'invalid later subject names its index',
        () => summarizeSubjects([{ attended: 1, held: 2 }, { attended: -1, held: 2 }]),
        /subjects\[1\] is invalid/
      ]
    ];

    cases.forEach(([name, fn, pattern]) => {
      test(name, () => {
        expect(fn).toThrow(TypeError);
        expect(fn).toThrow(pattern);
      });
    });
  });
});
