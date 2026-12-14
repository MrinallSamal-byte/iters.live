/**
 * "What do I need?" end-sem planner — pure, offline, no network.
 *
 * Exposes `window.MarksPlanner` in the browser and the same object via
 * `module.exports` under Node/Jest, mirroring linkEncoding.js /
 * study-tools.js. All results are plain data / plain text (never HTML),
 * so callers can safely assign them with textContent.
 *
 * Grade bands are copied exactly from the student-marks page
 * (client/js/pages/student-marks.js: renderMarksTable + renderGradeChart):
 *   >= 90 A+ · >= 80 A · >= 70 B+ · >= 60 B · < 60 C
 * There is no D/F or 35%/40%/50% band on that page — C is the catch-all
 * below 60, so targeting grade 'C' needs 0 further marks.
 *
 * API
 * ---
 * gradeFromPercent(percent)
 *   -> 'A+' | 'A' | 'B+' | 'B' | 'C', or null for invalid input
 *   (null/undefined/' '/NaN/Infinity/booleans/objects, or a finite
 *   percent outside 0..100). Numeric strings ('85') are accepted.
 *
 * neededForGrade({
 *   internal: { obtained, total },   // marks already secured internally
 *   endSem:   { total },             // marks available in the end sem
 *   target: 'A+' | 'A' | 'B+' | 'B' | 'C'        // grade band to reach
 *   // or: targetPercent: 80         // custom percent (0 < p <= 100);
 *                                    // takes precedence over `target`
 * })
 *   Flat aliases internalObtained / internalTotal / endSemTotal /
 *   targetTotal are also accepted. Numeric strings are accepted.
 *   Returns {
 *     neededMarks,        // end-sem marks needed, ceiled to 0.1 (0 if
 *                         // already secured; > endSem total if impossible;
 *                         // null when the input is invalid)
 *     feasible,           // neededMarks <= endSem total
 *     maxPossiblePercent, // overall % if the full end sem is scored (0.1)
 *     status,             // 'achievable' | 'borderline' | 'impossible'
 *                         // ('invalid' extends the enum for bad input)
 *     message,            // plain-text explanation
 *     targetPercent, targetGrade, minimumPercent, grandTotal
 *   }
 *   Status semantics: 'impossible' when even full end-sem marks cannot
 *   reach the target; 'borderline' when feasible but the needed marks
 *   exceed 80% of the end-sem total; otherwise 'achievable' (including
 *   already-secured, neededMarks 0).
 *
 * bestWorstCase({ internal: { obtained, total }, endSem: { total } })
 *   -> { worstMarks, bestMarks, grandTotal, worstPercent, bestPercent,
 *        worstGrade, bestGrade } assuming 0 / full end-sem marks, or
 *   null for invalid input. Percents are rounded to 0.1.
 */
(function () {
    'use strict';

    const GRADE_BANDS = Object.freeze([
        Object.freeze({ grade: 'A+', minPercent: 90 }),
        Object.freeze({ grade: 'A', minPercent: 80 }),
        Object.freeze({ grade: 'B+', minPercent: 70 }),
        Object.freeze({ grade: 'B', minPercent: 60 }),
        Object.freeze({ grade: 'C', minPercent: 0 })
    ]);
    const TARGET_PERCENT_BY_GRADE = new Map(
        GRADE_BANDS.map((band) => [band.grade, band.minPercent])
    );
    // Absorbs float noise when the true need lands exactly on a tenth
    // (e.g. 33.300000000000004) so it is not ceiled up to the next tenth.
    const CEIL_EPSILON = 1e-9;

    // Finite number or null. Empty strings and booleans count as "no
    // value" (Number('')/Number(true) would otherwise fake a 0/1),
    // while numeric strings from form inputs are accepted.
    function toFiniteNumber(value) {
        if (value == null || typeof value === 'boolean' || typeof value === 'object'
            || typeof value === 'function' || typeof value === 'symbol'
            || typeof value === 'bigint') {
            return null;
        }
        let parsed = value;
        if (typeof value === 'string') {
            const trimmed = value.trim();
            if (trimmed === '') return null;
            parsed = Number(trimmed);
        } else if (typeof value !== 'number') {
            return null;
        }
        return Number.isFinite(parsed) ? parsed : null;
    }

    function ceilToTenth(value) {
        if (value <= 0) return 0;
        const ceiled = Math.ceil(value * 10 - CEIL_EPSILON) / 10;
        return ceiled === 0 ? 0 : ceiled; // normalize -0
    }

    function roundToTenth(value) {
        const rounded = Math.round(value * 10) / 10;
        return rounded === 0 ? 0 : rounded; // normalize -0
    }

    // Derived percents can land a hair outside 0..100 in float
    // (e.g. 100.00000000000001); clamp before grading/displaying them.
    function clampPercent(value) {
        return Math.min(100, Math.max(0, value));
    }

    function formatNumber(value) {
        return String(value);
    }

    function formatPercent(value) {
        return String(roundToTenth(clampPercent(value)));
    }

    /**
     * Percent (0..100) -> grade using the student-marks page bands.
     * Invalid input (null, NaN, outside 0..100, non-numeric) -> null.
     * Below the B band (0..59.99) returns 'C', matching the page.
     */
    function gradeFromPercent(percent) {
        const value = toFiniteNumber(percent);
        if (value == null || value < 0 || value > 100) return null;
        for (const band of GRADE_BANDS) {
            if (value >= band.minPercent) return band.grade;
        }
        return null; // unreachable: the C band starts at 0
    }

    // Shared component parsing/validation for both planners.
    // Returns { obtained, internalTotal, endSemTotal } or { error }.
    function parseComponents(input) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
            return { error: 'Enter your internal marks obtained, internal total, and end-sem total.' };
        }
        const internal = (input.internal && typeof input.internal === 'object' && !Array.isArray(input.internal))
            ? input.internal : {};
        const endSem = (input.endSem && typeof input.endSem === 'object' && !Array.isArray(input.endSem))
            ? input.endSem : {};

        const obtained = toFiniteNumber(internal.obtained !== undefined ? internal.obtained : input.internalObtained);
        const internalTotal = toFiniteNumber(internal.total !== undefined ? internal.total : input.internalTotal);
        const endSemTotal = toFiniteNumber(endSem.total !== undefined ? endSem.total : input.endSemTotal);

        if (obtained == null) return { error: 'Enter the internal marks you have obtained so far.' };
        if (internalTotal == null || internalTotal <= 0) return { error: 'Enter a valid internal total (marks available internally).' };
        if (endSemTotal == null || endSemTotal <= 0) return { error: 'Enter a valid end-sem total (marks available in the end-sem exam).' };
        if (obtained < 0) return { error: 'Internal marks obtained cannot be negative.' };
        if (obtained > internalTotal) {
            return { error: 'Internal marks obtained (' + formatNumber(obtained) + ') cannot be more than the internal total (' + formatNumber(internalTotal) + ').' };
        }
        return { obtained, internalTotal, endSemTotal };
    }

    // targetPercent (or its targetTotal alias) wins over target grade.
    // Returns { percent, grade } or { error }.
    function parseTarget(input) {
        const rawPercent = input.targetPercent !== undefined && input.targetPercent !== null
            && !(typeof input.targetPercent === 'string' && input.targetPercent.trim() === '')
            ? input.targetPercent
            : (input.targetTotal !== undefined && input.targetTotal !== null
                && !(typeof input.targetTotal === 'string' && input.targetTotal.trim() === '')
                ? input.targetTotal : undefined);
        if (rawPercent !== undefined) {
            const percent = toFiniteNumber(rawPercent);
            if (percent == null || percent <= 0 || percent > 100) {
                return { error: 'Enter a target percentage between 0 and 100, or pick a target grade.' };
            }
            return { percent, grade: null };
        }

        if (typeof input.target !== 'string' || input.target.trim() === '') {
            return { error: 'Pick a target grade, or enter a target percentage.' };
        }
        const grade = input.target.replace(/\s+/g, '').toUpperCase();
        if (!TARGET_PERCENT_BY_GRADE.has(grade)) {
            return { error: 'Pick a target grade (A+, A, B+, B, or C), or enter a target percentage.' };
        }
        return { percent: TARGET_PERCENT_BY_GRADE.get(grade), grade };
    }

    function invalidResult(message) {
        return {
            neededMarks: null,
            feasible: false,
            maxPossiblePercent: null,
            status: 'invalid',
            message,
            targetPercent: null,
            targetGrade: null,
            minimumPercent: null,
            grandTotal: null
        };
    }

    /**
     * Marks needed in the end sem to reach the target grade/percent.
     * See the header for the full input/output contract.
     */
    function neededForGrade(input) {
        const components = parseComponents(input);
        if (components.error) return invalidResult(components.error);
        const target = parseTarget(input);
        if (target.error) return invalidResult(target.error);

        const { obtained, internalTotal, endSemTotal } = components;
        const grandTotal = internalTotal + endSemTotal;
        const rawNeeded = (target.percent / 100) * grandTotal - obtained;
        const neededMarks = ceilToTenth(rawNeeded);
        const feasible = rawNeeded <= endSemTotal + CEIL_EPSILON;
        const maxPossiblePercentRaw = clampPercent(((obtained + endSemTotal) / grandTotal) * 100);
        const minimumPercentRaw = clampPercent((obtained / grandTotal) * 100);

        let status;
        if (!feasible) status = 'impossible';
        else if (neededMarks > 0 && rawNeeded > endSemTotal * 0.8 + CEIL_EPSILON) status = 'borderline';
        else status = 'achievable';

        const targetLabel = target.grade
            ? target.grade
            : formatNumber(target.percent) + '%';
        const targetText = target.grade
            ? formatNumber(target.percent) + '% for grade ' + target.grade
            : formatNumber(target.percent) + '%';

        let message;
        if (neededMarks === 0) {
            message = 'Already secured: even scoring 0 in the end sem keeps you at '
                + formatPercent(minimumPercentRaw) + '% (grade ' + gradeFromPercent(minimumPercentRaw)
                + '), at or above the ' + targetText + ' you picked. No end-sem marks needed for that target.';
        } else if (!feasible) {
            message = 'Not possible: even full marks in the end sem (' + formatNumber(endSemTotal)
                + ') reach only ' + formatPercent(maxPossiblePercentRaw) + '% (grade '
                + gradeFromPercent(maxPossiblePercentRaw) + '), short of the ' + targetText
                + '. You would need ' + neededMarks.toFixed(1) + ' marks, more than the paper carries.';
        } else {
            const finalPercentRaw = clampPercent(((obtained + neededMarks) / grandTotal) * 100);
            message = 'You need ' + neededMarks.toFixed(1) + ' of ' + formatNumber(endSemTotal)
                + ' in the end sem to reach ' + targetText + ' (target ' + targetLabel + '). '
                + 'Scoring ' + neededMarks.toFixed(1) + ' takes you to '
                + formatPercent(finalPercentRaw) + '% (grade ' + gradeFromPercent(finalPercentRaw) + ').'
                + (status === 'borderline'
                    ? ' That is over 80% of the end-sem paper, so treat it as borderline.'
                    : '');
        }

        return {
            neededMarks,
            feasible,
            maxPossiblePercent: roundToTenth(maxPossiblePercentRaw),
            status,
            message,
            targetPercent: target.percent,
            targetGrade: target.grade,
            minimumPercent: roundToTenth(minimumPercentRaw),
            grandTotal
        };
    }

    /**
     * Overall percent/grade range from scoring 0 vs full marks in the
     * end sem. Returns null for invalid input (see parseComponents).
     */
    function bestWorstCase(input) {
        const components = parseComponents(input);
        if (components.error) return null;

        const { obtained, internalTotal, endSemTotal } = components;
        const grandTotal = internalTotal + endSemTotal;
        const worstPercentRaw = clampPercent((obtained / grandTotal) * 100);
        const bestPercentRaw = clampPercent(((obtained + endSemTotal) / grandTotal) * 100);

        return {
            worstMarks: obtained,
            bestMarks: obtained + endSemTotal,
            grandTotal,
            worstPercent: roundToTenth(worstPercentRaw),
            bestPercent: roundToTenth(bestPercentRaw),
            worstGrade: gradeFromPercent(worstPercentRaw),
            bestGrade: gradeFromPercent(bestPercentRaw)
        };
    }

    const MarksPlanner = {
        GRADE_BANDS,
        gradeFromPercent,
        neededForGrade,
        bestWorstCase
    };

    if (typeof window !== 'undefined') {
        window.MarksPlanner = MarksPlanner;
        window.marksPlanner = MarksPlanner;
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = MarksPlanner;
    }
})();
