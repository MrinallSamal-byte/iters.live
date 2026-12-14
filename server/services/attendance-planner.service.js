/**
 * Attendance planner (pure, deterministic — no I/O, no env, no AI key).
 *
 * Given attended/held counts and a target percent (default 75), answers:
 *   - neededToAttend: consecutive classes the student must attend to reach
 *     the target (0 when already at/above it, null only at a 100% target
 *     after a miss, which can never be recovered)
 *   - skippable: how many further classes can be missed while staying at
 *     or above the target (0 when below target / at the exact target)
 *   - percent: attendance percent rounded to 2 decimals (0 when held = 0)
 *
 * Boundary math is exact rational arithmetic on the decimal percent:
 * `targetPercent` is interpreted as the decimal its shortest round-trip
 * string names (99.9 means exactly 99.9%, 75.5 exactly 75.5%), converted
 * to a BigInt ratio, so no float error can leak into the counts. The old
 * float formula (`ceil(deficit / (1 - ratio) - 1e-9)`) inflated recovery
 * by one whenever the true quotient was an exact integer and the float
 * quotient landed >1e-9 above it — systematically at 99.9% (0/10 said
 * 9991 instead of 9990; dividing by 1 - ratio amplifies the error) and
 * for large held counts (e.g. 1684174/1871306 at 90% said 15 instead of
 * 14). The server surfaces (GET /attendance/bunk-plan and the AI
 * attendance-question) delegate here, so they inherit the fix; the
 * float copies in client/js/pages/student-attendance.js and
 * client/js/study-tools.js still need the same treatment. The historic
 * 1e-9 tolerance is retained, in classes, on top of the exact deficit:
 * a deficit of at most 1e-9 classes still counts as meeting the target,
 * which keeps float-computed targets such as 200/3 behaving as before
 * (e.g. 0/1 at 80% needs 4, not 5; 2/3 at 66.66666666666667% meets).
 * Boundary decisions never use the rounded `percent`, so 74.996%
 * displayed as "75%" is still below target.
 *
 * Count domain (overflow guard): `attended`/`held` must be safe integers
 * (0 <= count <= Number.MAX_SAFE_INTEGER = 9007199254740991). Counts above
 * that are rejected with TypeError instead of being allowed to overflow:
 * at ~1e308 scale `Number(BigInt)` yields Infinity, which JSON-serializes
 * to null — indistinguishable from the legitimate unrecoverable-at-100%
 * null — and out-of-safe-range counts cannot be represented exactly
 * anyway. Within this domain `percent` is computed by exact BigInt
 * division (`attended * 10000n / held`, round-half-up on the remainder),
 * so no float intermediate can overflow. Derived counts stay finite:
 * counts themselves are <= ~9e15, and neededToAttend is at most
 * ~held / (1 - ratio) — for any double target below 100% the decimal
 * 1 - ratio is >= 1e-16 (largest such target is 99.99999999999999), so
 * needed is <= ~9e31, far below Number.MAX_VALUE (~1.8e308).
 * skippable is at most ~1 / ratio, which for subnormal targets
 * (e.g. 5e-324%) would exceed Number.MAX_VALUE, so BigInt->Number of
 * derived counts is clamped at Number.MAX_VALUE as a final guard:
 * needed/skippable are always finite numbers (or the documented null),
 * never Infinity. summarizeSubjects sums rows in BigInt and throws
 * TypeError when the overall summed counts exceed MAX_SAFE_INTEGER.
 *
 * Error policy (one policy, used everywhere): invalid input throws a
 * TypeError with a clear `attendance-planner: ...` message. Nothing
 * returns a structured error object; a route wiring this up should catch
 * TypeError and answer 400. Valid edge cases (held = 0, already below
 * target, 100% target) do NOT throw — see `status` in the return value.
 *
 * Canonical counts are { attended, held }; for convenience the codebase's
 * existing row shapes are also accepted as fallbacks (first defined wins):
 * attended <- present_count <- present, held <- total_classes <- total.
 */

const DEFAULT_TARGET_PERCENT = 75;
const EPSILON = 1e-9;
// 1 / EPSILON as a BigInt scale, for exact deficit comparisons.
const EPSILON_SCALE = 1000000000n;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_NUMBER_BIGINT = BigInt(Number.MAX_VALUE);

/**
 * BigInt -> Number that can never yield Infinity: values beyond the
 * largest finite double clamp to Number.MAX_VALUE (reachable only for
 * skippable at subnormal targets, where the exact count is ~1/ratio).
 */
function bigIntToFiniteNumber(value) {
  if (value > MAX_NUMBER_BIGINT) return Number.MAX_VALUE;
  if (value < -MAX_NUMBER_BIGINT) return -Number.MAX_VALUE;
  return Number(value);
}

function fmt(value) {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

function resolveTarget(targetOrOptions) {
  if (targetOrOptions === undefined) return DEFAULT_TARGET_PERCENT;

  let candidate = targetOrOptions;
  if (
    candidate !== null
    && typeof candidate === 'object'
    && !Array.isArray(candidate)
  ) {
    candidate = candidate.targetPercent !== undefined
      ? candidate.targetPercent
      : candidate.threshold;
    if (candidate === undefined) return DEFAULT_TARGET_PERCENT;
  }

  if (
    typeof candidate !== 'number'
    || !Number.isFinite(candidate)
    || candidate <= 0
    || candidate > 100
  ) {
    throw new TypeError(
      `attendance-planner: targetPercent must be a finite number > 0 and <= 100 (received ${fmt(candidate)})`
    );
  }
  return candidate;
}

function gcdBigInt(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const remainder = x % y;
    x = y;
    y = remainder;
  }
  return x;
}

/**
 * Exact ratio for a validated targetPercent, from its decimal string
 * (handles exponent form, e.g. 1e-7 -> 1/10000000). Returns a reduced
 * BigInt fraction { ratioNum, ratioDen } with 0 < ratio <= 1.
 */
function targetToRatio(targetPercent) {
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(targetPercent));
  if (!match) {
    // Unreachable for a validated finite number in (0, 100]; kept as a
    // guard so a surprising String() form fails loudly, not silently.
    throw new TypeError(
      `attendance-planner: targetPercent must be a finite number > 0 and <= 100 (received ${fmt(targetPercent)})`
    );
  }
  const intPart = match[1];
  const fracPart = match[2] || '';
  const exponent = match[3] ? Number(match[3]) : 0;
  const digits = (intPart + fracPart).replace(/^0+/, '') || '0';
  const scale = exponent - fracPart.length;

  let ratioNum;
  let ratioDen;
  if (scale >= 0) {
    ratioNum = BigInt(digits) * (10n ** BigInt(scale));
    ratioDen = 100n;
  } else {
    ratioNum = BigInt(digits);
    ratioDen = (10n ** BigInt(-scale)) * 100n;
  }
  const divisor = gcdBigInt(ratioNum, ratioDen);
  return { ratioNum: ratioNum / divisor, ratioDen: ratioDen / divisor };
}

function firstDefined(input, keys) {
  for (const key of keys) {
    if (input[key] !== undefined && input[key] !== null) return input[key];
  }
  return undefined;
}

function validateCounts(attended, held) {
  if (
    !Number.isSafeInteger(attended) || !Number.isSafeInteger(held)
    || attended < 0 || held < 0
  ) {
    throw new TypeError(
      'attendance-planner: attended and held must be safe integers >= 0 '
      + 'and <= Number.MAX_SAFE_INTEGER '
      + `(received attended=${fmt(attended)}, held=${fmt(held)})`
    );
  }
  if (attended > held) {
    throw new TypeError(
      `attendance-planner: attended (${attended}) cannot exceed held (${held})`
    );
  }
}

/**
 * Plan a single subject / aggregate from raw counts.
 *
 * @param {{attended:number, held:number}
 *        |{present_count:number, total_classes:number}
 *        |{attended:number, total:number}} input
 * @param {number|{targetPercent:number}|{threshold:number}} [targetOrOptions]
 *        target percent, default 75. Must be a number > 0 and <= 100.
 * @returns {{
 *   attended:number, held:number, targetPercent:number,
 *   percent:number, percentExact:(number|null),
 *   meetsTarget:boolean, belowTarget:boolean,
 *   status:'no-classes-held'|'at-or-above-target'|'below-target',
 *   neededToAttend:(number|null), skippable:number,
 *   canMiss:number, recoverNeeded:(number|null)
 * }}
 *   `canMiss`/`recoverNeeded` are aliases of `skippable`/`neededToAttend`
 *   using the existing bunk-plan vocabulary. `percentExact` is the
 *   unrounded ratio (null when held = 0, where `percent` is 0 by the
 *   server's overall-percentage convention). With held = 0,
 *   neededToAttend is 1: attending the next class gives 100%.
 */
function planAttendance(input, targetOrOptions) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError(
      'attendance-planner: input must be an object like { attended, held } '
      + `(received ${fmt(Array.isArray(input) ? 'array' : input)})`
    );
  }

  const targetPercent = resolveTarget(targetOrOptions);
  const attended = firstDefined(input, ['attended', 'present_count', 'present']);
  const held = firstDefined(input, ['held', 'total_classes', 'total']);
  validateCounts(attended, held);

  // percent rounded to 2 decimals by exact BigInt division
  // (attended * 10000n / held, round-half-up on the remainder): counts are
  // safe integers, so the product is exact in BigInt and the quotient is
  // <= 10000 — no float intermediate can overflow to Infinity.
  let percent = 0;
  if (held > 0) {
    const numerator = BigInt(attended) * 10000n;
    const denominator = BigInt(held);
    let hundredths = numerator / denominator;
    const remainder = numerator % denominator;
    if (remainder * 2n >= denominator) hundredths += 1n;
    percent = Number(hundredths) / 100;
  }
  const percentExact = held > 0 ? (attended / held) * 100 : null;

  if (held === 0) {
    return {
      attended,
      held,
      targetPercent,
      percent,
      percentExact,
      meetsTarget: false,
      belowTarget: false,
      status: 'no-classes-held',
      neededToAttend: 1,
      skippable: 0,
      canMiss: 0,
      recoverNeeded: 1
    };
  }

  // Exact deficit in BigInt: deficitNum / ratioDen classes. Meeting the
  // target (within the retained EPSILON class tolerance) is
  // deficitNum * EPSILON_SCALE <= ratioDen.
  const { ratioNum, ratioDen } = targetToRatio(targetPercent);
  const deficitNum = (ratioNum * BigInt(held)) - (BigInt(attended) * ratioDen);
  const meetsTarget = (deficitNum * EPSILON_SCALE) <= ratioDen;

  let neededToAttend;
  if (meetsTarget) {
    neededToAttend = 0;
  } else if (ratioNum >= ratioDen) {
    // A missed class can never be recovered at a 100% requirement.
    neededToAttend = null;
  } else {
    // Smallest n with deficit after n attended classes within tolerance:
    // (deficitNum - n*(ratioDen-ratioNum)) * SCALE <= ratioDen.
    const numerator = (deficitNum * EPSILON_SCALE) - ratioDen;
    const denominator = (ratioDen - ratioNum) * EPSILON_SCALE;
    const needed = (numerator + denominator - 1n) / denominator;
    neededToAttend = bigIntToFiniteNumber(needed < 1n ? 1n : needed);
  }

  // Largest s with the target still met (within tolerance) after s
  // missed classes; 0 when below target. At ratio = 1 this is 0 for a
  // perfect record: nothing is skippable.
  let skippable = 0;
  if (meetsTarget) {
    const numerator = ratioDen - (deficitNum * EPSILON_SCALE);
    skippable = bigIntToFiniteNumber(numerator / (ratioNum * EPSILON_SCALE));
  }

  return {
    attended,
    held,
    targetPercent,
    percent,
    percentExact,
    meetsTarget,
    belowTarget: !meetsTarget,
    status: meetsTarget ? 'at-or-above-target' : 'below-target',
    neededToAttend,
    skippable,
    canMiss: skippable,
    recoverNeeded: neededToAttend
  };
}

/**
 * Plan one summary row, preserving its identity. Accepts the canonical
 * shape plus the summary rows used elsewhere in the codebase
 * ({ subject, subject_code, present_count, total_classes }); any stored
 * `percentage` is ignored and recomputed from the counts.
 *
 * @returns the planAttendance result plus
 *   { subject:string, subjectCode:(string|null) } — 'Unknown'/null when
 *   the row carries no usable name/code.
 */
function planForSubject(subject, targetOrOptions) {
  if (!subject || typeof subject !== 'object' || Array.isArray(subject)) {
    throw new TypeError(
      'attendance-planner: subject must be an object like '
      + `{ subject, attended, held } (received ${fmt(Array.isArray(subject) ? 'array' : subject)})`
    );
  }

  const plan = planAttendance(subject, targetOrOptions);

  const name = [subject.subject, subject.name, subject.subject_code, subject.subjectCode]
    .find((value) => typeof value === 'string' && value.length > 0);
  const code = [subject.subject_code, subject.subjectCode]
    .find((value) => typeof value === 'string' && value.length > 0);

  return {
    subject: name || 'Unknown',
    subjectCode: code || null,
    ...plan
  };
}

/**
 * Per-subject summary: plan every row, plus the plan for the summed
 * counts. Rows are kept in input order and held = 0 rows are included
 * (status 'no-classes-held'); they do not affect the overall sums. An
 * empty array is valid and yields the held = 0 overall plan. Sums are
 * accumulated in BigInt; when they exceed Number.MAX_SAFE_INTEGER the
 * overall counts are out of the planner's count domain and a TypeError
 * is thrown, rather than planning from a lossy float sum.
 *
 * @param {Array} subjects
 * @param {number|{targetPercent:number}|{threshold:number}} [targetOrOptions]
 * @returns {{
 *   targetPercent:number,
 *   subjects:Array,
 *   overall:object,
 *   counts:{subjectCount:number, belowTargetCount:number,
 *           atOrAboveTargetCount:number, noClassesHeldCount:number}
 * }}
 */
function summarizeSubjects(subjects, targetOrOptions) {
  const targetPercent = resolveTarget(targetOrOptions);
  if (!Array.isArray(subjects)) {
    throw new TypeError(
      `attendance-planner: subjects must be an array (received ${fmt(subjects)})`
    );
  }

  const planned = subjects.map((subject, index) => {
    try {
      return planForSubject(subject, targetPercent);
    } catch (error) {
      if (error instanceof TypeError) {
        throw new TypeError(
          `attendance-planner: subjects[${index}] is invalid: ${error.message}`
        );
      }
      throw error;
    }
  });

  let totalAttendedBig = 0n;
  let totalHeldBig = 0n;
  for (const item of planned) {
    totalAttendedBig += BigInt(item.attended);
    totalHeldBig += BigInt(item.held);
  }
  if (totalAttendedBig > MAX_SAFE_BIGINT || totalHeldBig > MAX_SAFE_BIGINT) {
    throw new TypeError(
      'attendance-planner: subjects overall counts exceed '
      + 'Number.MAX_SAFE_INTEGER '
      + `(received attended=${totalAttendedBig}, held=${totalHeldBig})`
    );
  }
  const totalAttended = Number(totalAttendedBig);
  const totalHeld = Number(totalHeldBig);

  return {
    targetPercent,
    subjects: planned,
    overall: planAttendance({ attended: totalAttended, held: totalHeld }, targetPercent),
    counts: {
      subjectCount: planned.length,
      belowTargetCount: planned.filter((item) => item.belowTarget).length,
      atOrAboveTargetCount: planned.filter((item) => item.meetsTarget).length,
      noClassesHeldCount: planned.filter((item) => item.status === 'no-classes-held').length
    }
  };
}

module.exports = {
  DEFAULT_TARGET_PERCENT,
  EPSILON,
  planAttendance,
  planForSubject,
  summarizeSubjects
};
