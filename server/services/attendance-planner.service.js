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
 * Math mirrors the existing bunk-plan implementations so results agree at
 * boundaries:
 *   - server: GET /attendance/bunk-plan in server/routes/attendance.routes.js
 *     (canMiss / recoverNeeded, with the 1e-9 epsilon and null at 100%)
 *   - client: computeBunkRowsFromSummary in
 *     client/js/pages/student-attendance.js (same epsilon; e.g. 0/1 at an
 *     80% target needs 4, not 5 — float error alone would inflate it to 5)
 * Boundary decisions use the exact ratio (deficit <= 1e-9), never the
 * rounded `percent`, so 74.996% displayed as "75%" is still below target.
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

function firstDefined(input, keys) {
  for (const key of keys) {
    if (input[key] !== undefined && input[key] !== null) return input[key];
  }
  return undefined;
}

function validateCounts(attended, held) {
  if (
    !Number.isInteger(attended) || !Number.isInteger(held)
    || attended < 0 || held < 0
  ) {
    throw new TypeError(
      'attendance-planner: attended and held must be integers >= 0 '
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
  const ratio = targetPercent / 100;
  const attended = firstDefined(input, ['attended', 'present_count', 'present']);
  const held = firstDefined(input, ['held', 'total_classes', 'total']);
  validateCounts(attended, held);

  const percent = held > 0 ? Number(((attended * 100) / held).toFixed(2)) : 0;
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

  const deficit = ratio * held - attended;
  const meetsTarget = deficit <= EPSILON;

  let neededToAttend;
  if (deficit <= EPSILON) {
    neededToAttend = 0;
  } else if (ratio >= 1) {
    // A missed class can never be recovered at a 100% requirement.
    neededToAttend = null;
  } else {
    neededToAttend = Math.max(
      1,
      Math.ceil((deficit / (1 - ratio)) - EPSILON)
    );
  }

  // At ratio = 1 this is floor(attended - held + eps) = 0 for a perfect
  // record and negative (clamped to 0) otherwise: nothing is skippable.
  const skippable = Math.max(
    0,
    Math.floor((attended / ratio) - held + EPSILON)
  );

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
 * empty array is valid and yields the held = 0 overall plan.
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

  const totalAttended = planned.reduce((sum, item) => sum + item.attended, 0);
  const totalHeld = planned.reduce((sum, item) => sum + item.held, 0);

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
