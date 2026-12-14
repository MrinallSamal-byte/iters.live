const express = require('express');
const router = express.Router();
const { verifyToken, optionalAuth } = require('../middleware/auth');
const aiService = require('../services/ai.service');
const { db, isFirebaseAdminReady } = require('../database/firebase');
const { getRecord, listRecords } = require('../services/firebase-data.service');
const { getPortalSnapshotForUser, buildMarksRouteData, buildAttendanceRouteData } = require('../services/soa-data.service');
const rateLimit = require('express-rate-limit');
const { rateLimitKey } = require('../middleware/request-context');
const { planAttendance } = require('../services/attendance-planner.service');

// Anonymous visitors can use the public landing-page chatbot, but each LLM call
// costs money, so they get a much tighter budget than signed-in users.
const guestChatLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => Boolean(req.user && (req.user.id || req.user.uid)),
    message: { success: false, message: 'Too many chat requests. Please sign in or try again later.' }
});

// Signed-in users previously skipped the chat limiter entirely, leaving only
// the coarse global /api/ limiter (600/15min) between a user and unbounded
// LLM spend. Give them a larger — but still bounded — per-user budget.
const authChatLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: rateLimitKey,
    skip: (req) => !Boolean(req.user && (req.user.id || req.user.uid)),
    message: { success: false, message: 'Too many chat requests. Please try again later.' }
});

// Expensive authenticated LLM endpoints (study plan, assignment feedback,
// tutor recommendations). Recommendations are local computation and stay on
// the global limiter only. Predict-performance is also local computation,
// but it persists a record per call, so it shares this limiter to bound
// Firestore write/storage cost per user.
const expensiveAiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: rateLimitKey,
    message: { success: false, message: 'Too many AI requests. Please try again later.' }
});

/**
 * AI Routes for Educational Assistance
 * Part of ITERasn hub Enhancement Suite
 * 
 * Note: Migrated from SQL to Firestore
 */

/**
 * Finite percentage or null. Null/undefined/non-numeric values mean
 * "unknown" (portal rows carry percentage:null when counts are missing)
 * and must be excluded by callers rather than coerced to a false 0%.
 * @param {*} value - Raw percentage value
 * @returns {number|null} Parsed percentage or null when unknown
 */
function pctOf(value) {
    const parsed = parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Route-layer error logging must never dump whole upstream Error objects
 * (audit F13): provider SDK errors can embed response bodies/config in
 * arbitrary properties/stack text. Log only the message and status code.
 */
function logAiRouteError(label, error) {
    const isObject = error !== null && typeof error === 'object';
    const message = isObject && typeof error.message === 'string' && error.message
        ? error.message
        : (typeof error === 'string' && error ? error : 'Unknown error');
    const rawStatus = isObject ? (error.statusCode ?? error.status) : undefined;
    console.error(label, { message, statusCode: Number.isFinite(rawStatus) ? rawStatus : 500 });
}

/**
 * Subject display name across the marks/attendance/courses dialects:
 * structured rows use name/subject, table-derived portal rows use the
 * normalized headers subjectname/coursename/subname.
 * @param {Object|string} entry - Marks, attendance or course row
 * @returns {string|null} Subject name or null when absent
 */
function subjectNameOf(entry) {
    if (typeof entry === 'string') return entry || null;
    if (!entry || typeof entry !== 'object') return null;
    return entry.name || entry.subject || entry.subjectname || entry.coursename || entry.subname || null;
}

/**
 * Helper function to calculate percentage from marks data.
 * Accepts the teacher-collection dialect (marks_obtained/total_marks),
 * the camelCase marksObtained/totalMarks form, and the portal dialect
 * (marks/total_marks, optionally with a precomputed percentage).
 * @param {Object} marksItem - Marks data object
 * @returns {number|null} Calculated percentage, or null when the row
 *   carries no score (callers exclude nulls instead of scoring 0%)
 */
function calculatePercentage(marksItem) {
    if (!marksItem || typeof marksItem !== 'object') return null;
    const obtained = Number(marksItem.marks_obtained ?? marksItem.marksObtained ?? marksItem.marks);
    const total = Number(marksItem.total_marks ?? marksItem.totalMarks);
    if (Number.isFinite(obtained) && Number.isFinite(total) && total > 0) {
        return (obtained / total) * 100;
    }
    return pctOf(marksItem.percentage);
}

/**
 * Volume caps for AI context rows (audit F6). The normalizers previously
 * had no caps at all: DB/snapshot rows flowed into every AI call (and into
 * tutor/predict averages and persisted input_data) unbounded — a student
 * or teacher with thousands of rows/subject strings made each call pay
 * for all of them. 200 rows and 120-char subjects are far above a real
 * student's subjects/exams, so normal results are unchanged; the
 * 120-char subject bound matches the existing sanitizeCustomData limit.
 * The loader additionally bounds its collection reads (see
 * AI_CONTEXT_LIST_LIMIT in loadStudentAiContext).
 */
const AI_CONTEXT_MAX_ROWS = 200;
const AI_CONTEXT_SUBJECT_MAX = 120;

function capAiContextSubject(value) {
    if (typeof value !== 'string' || value.length <= AI_CONTEXT_SUBJECT_MAX) return value;
    let capped = value.slice(0, AI_CONTEXT_SUBJECT_MAX);
    const lastCode = capped.charCodeAt(capped.length - 1);
    if (lastCode >= 0xD800 && lastCode <= 0xDBFF) capped = capped.slice(0, -1);
    return capped;
}

/**
 * Normalize marks rows to the [{subject, percentage}] shape ai.service
 * consumes, dropping rows whose percentage is unknown (null) instead of
 * passing them through as a false 0%.
 */
function normalizeMarksForAi(marksData) {
    const normalized = [];
    for (const item of (Array.isArray(marksData) ? marksData : []).slice(0, AI_CONTEXT_MAX_ROWS)) {
        const percentage = calculatePercentage(item);
        if (percentage === null) continue;
        normalized.push({ subject: capAiContextSubject(subjectNameOf(item)), percentage });
    }
    return normalized;
}

/**
 * Normalize attendance rows to [{subject, percentage}], dropping rows
 * with an unknown (null) percentage instead of coercing them to 0%.
 */
function normalizeAttendanceForAi(attendanceData) {
    const normalized = [];
    for (const item of (Array.isArray(attendanceData) ? attendanceData : []).slice(0, AI_CONTEXT_MAX_ROWS)) {
        const percentage = pctOf(item && item.percentage);
        if (percentage === null) continue;
        normalized.push({ subject: capAiContextSubject(subjectNameOf(item)), percentage });
    }
    return normalized;
}

// Strict numeric parsing, mirroring the attendance parsers further down:
// Number() alone would accept booleans (true -> 1), arrays ([4] -> 4,
// [] -> 0), hex ("0x4") and whitespace-padded strings. Accept only a real
// JSON number or a plain decimal string (form-encoded clients send strings).
const STRICT_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const STRICT_INTEGER_RE = /^-?\d+$/;

function parseStrictDecimal(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string' && STRICT_DECIMAL_RE.test(value)) {
        const num = Number(value);
        return Number.isFinite(num) ? num : null;
    }
    return null;
}

function parseStrictInteger(value) {
    if (typeof value === 'number') return Number.isInteger(value) ? value : null;
    if (typeof value === 'string' && STRICT_INTEGER_RE.test(value)) {
        const num = Number(value);
        return Number.isSafeInteger(num) ? num : null;
    }
    return null;
}

// C0 controls (except tab/LF/CR, which ordinary prose may contain), bidi
// controls, and the exotic invisible ranges from ai.service's
// DELIMITER_INVISIBLE_RE that this route set previously missed (variation
// selectors U+FE0E/F, interlinear annotation U+FFF9-FFFB, musical format
// U+1D173-1D182, tag chars U+E0001/U+E0020-E007F) are invisible spoofing
// material and never legitimate content. The `u` flag is required for the
// astral ranges. Shared by the chat-reply strip and sanitizeProviderOutput.
const CONTROL_OR_BIDI_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u061C\u200E\u200F\u202A-\u202E\u2066-\u206F\uFE0E\uFE0F\uFFF9-\uFFFB\u{1D173}-\u{1D182}\u{E0001}\u{E0020}-\u{E007F}]/gu;

function stripControlAndBidi(text) {
    return typeof text === 'string' ? text.replace(CONTROL_OR_BIDI_RE, '') : text;
}

// Defense in depth for provider JSON (study plan / tutor / feedback return
// parsed model output verbatim from ai.service, unlike the study tools whose
// fields are rebuilt there): strip HTML-looking tags and invisible controls
// from every string, cap string/array/object sizes, and drop prototype keys.
// Legitimate comparisons ("a < b") survive — only letter-led tags are removed.
const PROVIDER_STRING_MAX = 5000;

function cleanProviderString(value) {
    // Strip invisibles first: `<\uFE0Fscript>` collapses to `<script>` so the
    // tag strip below still removes it, instead of the invisible removal
    // splicing a fresh tag into the sanitized output. The trailing strip is
    // a harmless idempotent second pass over the tag-stripped text.
    let cleaned = value
        .replace(CONTROL_OR_BIDI_RE, '')
        .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
        .replace(/<\/?[a-zA-Z][^>]*$/, ' ')
        .replace(CONTROL_OR_BIDI_RE, '');
    if (cleaned.length > PROVIDER_STRING_MAX) {
        cleaned = cleaned.slice(0, PROVIDER_STRING_MAX);
        const lastCode = cleaned.charCodeAt(cleaned.length - 1);
        if (lastCode >= 0xD800 && lastCode <= 0xDBFF) cleaned = cleaned.slice(0, -1);
    }
    return cleaned;
}

function sanitizeProviderOutput(value, depth = 0) {
    if (typeof value === 'string') return cleanProviderString(value);
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'boolean' || value === null) return value;
    if (Array.isArray(value)) {
        if (depth > 8) return [];
        return value.slice(0, 100).map((item) => sanitizeProviderOutput(item, depth + 1));
    }
    if (typeof value === 'object') {
        if (depth > 8) return {};
        const out = {};
        for (const [key, item] of Object.entries(value).slice(0, 50)) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
            out[key] = sanitizeProviderOutput(item, depth + 1);
        }
        return out;
    }
    return null;
}

function sanitizeCustomPercentageRows(rows, normalize) {
    if (!Array.isArray(rows)) return undefined;
    // The normalizers now truncate over-long DB subjects, but what-if
    // customData keeps its existing strict contract: a subject whose
    // trimmed length exceeds the cap drops the row (checked here on the
    // raw row, before normalization truncates it).
    const boundedRows = rows.slice(0, 100).filter((row) => {
        const subject = subjectNameOf(row);
        return !(typeof subject === 'string' && subject.trim().length > AI_CONTEXT_SUBJECT_MAX);
    });
    return normalize(boundedRows)
        .filter((row) => typeof row.subject === 'string'
            && row.subject.trim() !== ''
            && row.subject.trim().length <= 120
            && Number.isFinite(row.percentage)
            && row.percentage >= 0 && row.percentage <= 100)
        .map((row) => ({ subject: row.subject.trim(), percentage: row.percentage }));
}

/**
 * customData is spread over the prediction input for what-if scenarios,
 * but raw client marks entries ({marks_obtained, ...}) would otherwise
 * reach ai.service, which reads only .percentage and would score them a
 * present-but-zero 0%. Run marks/attendance entries through the same
 * normalization as server-loaded data; non-array values are dropped.
 * Everything besides those two what-if arrays is allowlisted: previously
 * arbitrary rest keys were spread into studentData (and persisted verbatim
 * as input_data), so a caller could smuggle unbounded nested junk into
 * Firestore and override assignments/weakSubjects with wrong-typed values
 * that poison the prediction math. assignments is kept only when both
 * counters are valid strict integers; studyHours is never taken from
 * customData (the validated top-level field owns it).
 */
function sanitizeCustomData(customData) {
    if (!customData || typeof customData !== 'object' || Array.isArray(customData)) return {};
    const safe = {};
    const marks = sanitizeCustomPercentageRows(customData.marks, normalizeMarksForAi);
    if (marks !== undefined) safe.marks = marks;
    const attendance = sanitizeCustomPercentageRows(customData.attendance, normalizeAttendanceForAi);
    if (attendance !== undefined) safe.attendance = attendance;
    if (Array.isArray(customData.weakSubjects)) {
        safe.weakSubjects = customData.weakSubjects.slice(0, 50)
            .filter((s) => typeof s === 'string' && s.trim() !== '' && s.trim().length <= 120)
            .map((s) => s.trim());
    }
    const assignments = customData.assignments;
    if (assignments && typeof assignments === 'object' && !Array.isArray(assignments)) {
        const completed = parseStrictInteger(assignments.completed);
        const total = parseStrictInteger(assignments.total);
        if (completed !== null && total !== null
            && completed >= 0 && completed <= 100000 && total >= 0 && total <= 100000) {
            safe.assignments = { completed, total };
        }
    }
    return safe;
}

function asRegNumberString(value) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return undefined;
}

/**
 * The registration number carried by server-written portal fields on the
 * caller's OWN users doc — the strongest verified marker available for
 * gating the registration-number-keyed portal snapshot tier (audit F5).
 *
 * Deliberately NOT accepted as proof:
 * - req.user registration claims (token claims echo the stored record /
 *   registration-time input), and
 * - the top-level `registration_number` field: open student registration
 *   (auth.routes.js) writes the client-claimed value verbatim, with the
 *   doc id equal to the claim, so an attacker who registers claiming a
 *   victim's registration number "matches" by construction.
 *
 * `portalRegistrationNumber` / `profile.registration*` /
 * `portalData.profile.registrationNumber` are written only by the
 * server-side portal import persist (soa-data buildFirestoreUpdate);
 * the profile-update endpoint is allowlisted (phone/bio/skills/
 * social_links) and cannot set them.
 */
function portalRegistrationNumberOf(userData) {
    if (!userData || typeof userData !== 'object') return undefined;
    return asRegNumberString(userData.portalRegistrationNumber)
        || asRegNumberString(userData.profile && (userData.profile.registrationNumber || userData.profile.registration_number))
        || asRegNumberString(userData.portalData && userData.portalData.profile && userData.portalData.profile.registrationNumber)
        || undefined;
}

/**
 * Registration-number candidates exposed by a returned portal snapshot,
 * for post-validating snapshot ownership in the loader (see there).
 */
function snapshotRegNumbersOf(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return [];
    const raw = snapshot.rawUserData && typeof snapshot.rawUserData === 'object' ? snapshot.rawUserData : {};
    const candidates = [
        raw.portalRegistrationNumber,
        raw.profile && raw.profile.registration_number,
        raw.profile && raw.profile.registrationNumber,
        snapshot.normalizedData && snapshot.normalizedData.profile && snapshot.normalizedData.profile.registrationNumber,
        snapshot.status && snapshot.status.profileSummary && snapshot.status.profileSummary.registrationNumber
    ];
    return candidates.map(asRegNumberString).filter(Boolean);
}

const STUDY_NOTES_MAX = 20000;
const STUDY_DIFFICULTIES = ['easy', 'medium', 'hard', 'mixed'];

// Returns { value } or { error: message }. Mirrors existing route caps:
// string-typed, trim-non-empty, length-capped; enums allow-listed; integers
// range-checked. Non-string notes/title/subject are rejected because a
// non-string interpolated into the prompt is the unbounded-prompt hole the
// chat route already guards against. req.body.systemPrompt is never read
// on study endpoints: the only untrusted text is `notes`, and it gets no
// instruction channel (the service delimits it in the user message only).
function parseStudyNotesBody(body, { countField } = {}) {
    const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (typeof input.notes !== 'string' || input.notes.trim() === '') {
        return { error: 'Notes text is required' };
    }
    if (input.notes.length > STUDY_NOTES_MAX) {
        return { error: `Notes must be ${STUDY_NOTES_MAX} characters or fewer` };
    }
    for (const [field, max] of [['title', 120], ['subject', 80]]) {
        if (input[field] !== undefined && input[field] !== null
            && (typeof input[field] !== 'string' || input[field].length > max)) {
            return { error: `${field} must be text of ${max} characters or fewer` };
        }
    }
    const value = { notes: input.notes, title: input.title || '', subject: input.subject || '' };
    if (countField) {
        const count = input.count === undefined || input.count === null ? 10 : parseStrictInteger(input.count);
        if (count === null || count < 1 || count > 20) {
            return { error: 'count must be an integer between 1 and 20' };
        }
        value.count = count;
    }
    if (input.difficulty !== undefined && input.difficulty !== null
        && !STUDY_DIFFICULTIES.includes(input.difficulty)) {
        return { error: 'difficulty must be easy, medium, hard or mixed' };
    }
    value.difficulty = input.difficulty || 'mixed';
    return { value };
}

// Attendance counts are classroom counters: even a lifetime total for one
// subject is in the hundreds/thousands, so 100000 is a generous hard cap.
// Bounding both counters keeps every derived value in
// computeAttendanceAnswer finite — without it, e.g. 1e308/1e308 makes
// attended/ratio overflow to Infinity, which JSON-serializes as null while
// the answer text says "Infinity" (verify-batch3-adversarial attendance
// minors). Reject anything above the cap instead of clamping.
const ATTENDANCE_COUNT_MAX = 100000;
// Plain decimal integer strings only: "5.0", "0x10" and "5e3" must not
// slip through Number() coercion as if they were integers.
const ATTENDANCE_COUNT_STRING_RE = /^-?\d+$/;
// targetPercent may be fractional (75.5 is a legitimate target), but a
// string form must still be plain decimal notation — no hex/exponent/
// Infinity/whitespace coercion either.
const TARGET_PERCENT_STRING_RE = /^-?\d+(?:\.\d+)?$/;

// Attendance planner math — delegated to planAttendance, the same
// 1e-9-epsilon planner behind GET /attendance/bunk-plan, so the two
// surfaces cannot drift (they did at held=0: this route said
// recoverNeeded 0, the planner says 1 — attending the next class gives
// 100%). Computed from caller-supplied counters only; no LLM ever
// touches these numbers. Legacy field names (percentage, below) are kept
// alongside the planner vocabulary (percent, belowTarget, ...).
function computeAttendanceAnswer({ attended, held, targetPercent }) {
    const plan = planAttendance({ attended, held }, targetPercent);
    const { recoverNeeded, canMiss, belowTarget } = plan;

    let answer;
    if (plan.status === 'no-classes-held') {
        answer = 'No classes held yet, so there is no attendance to plan from. Attend the next class to get to 100%.';
    } else if (belowTarget && recoverNeeded === null) {
        answer = `You are below ${plan.targetPercent}% and cannot recover by attending future classes alone at a ${plan.targetPercent}% requirement.`;
    } else if (belowTarget) {
        answer = `Attend ${recoverNeeded} more ${recoverNeeded === 1 ? 'class' : 'classes'} to get back to ${plan.targetPercent}%.`;
    } else if (canMiss === 0) {
        answer = `You cannot miss any more classes right now without dropping below ${plan.targetPercent}%.`;
    } else {
        answer = `You can miss ${canMiss} more ${canMiss === 1 ? 'class' : 'classes'} and stay at or above ${plan.targetPercent}%.`;
    }

    return {
        attended: plan.attended,
        held: plan.held,
        targetPercent: plan.targetPercent,
        percentage: plan.percent,
        percent: plan.percent,
        percentExact: plan.percentExact,
        canMiss: plan.canMiss,
        skippable: plan.skippable,
        recoverNeeded: plan.recoverNeeded,
        neededToAttend: plan.neededToAttend,
        below: plan.belowTarget,
        belowTarget: plan.belowTarget,
        meetsTarget: plan.meetsTarget,
        status: plan.status,
        answer
    };
}

// Strict counter parsing: a JSON number must be a safe integer within
// [0, ATTENDANCE_COUNT_MAX]; a string must match ATTENDANCE_COUNT_STRING_RE
// exactly (no trim/coercion of "5.0"/"0x10"/"5e3"/" 5") and then satisfy
// the same bounds. Negatives, non-finite values and anything above the
// cap are 400s, never clamped/coerced into a plausible-looking answer.
function parseAttendanceCount(value, field) {
    const error = `${field} must be a non-negative integer up to ${ATTENDANCE_COUNT_MAX}`;
    let num;
    if (typeof value === 'number') {
        num = value;
    } else if (typeof value === 'string' && ATTENDANCE_COUNT_STRING_RE.test(value)) {
        num = Number(value);
    } else {
        return { error };
    }
    if (!Number.isSafeInteger(num) || num < 0 || num > ATTENDANCE_COUNT_MAX) {
        return { error };
    }
    return { value: num === 0 ? 0 : num };
}

// Same strictness for targetPercent, with its existing 1..100 range kept
// (fractional targets like 75.5 remain allowed, as the planner accepts
// any finite target in (0, 100]).
function parseAttendanceTargetPercent(value) {
    const error = 'targetPercent must be a number between 1 and 100';
    let num;
    if (typeof value === 'number') {
        num = value;
    } else if (typeof value === 'string' && TARGET_PERCENT_STRING_RE.test(value)) {
        num = Number(value);
    } else {
        return { error };
    }
    if (!Number.isFinite(num) || num < 1 || num > 100) {
        return { error };
    }
    return { value: num };
}

// Server-derived chat personas (audit F1). The client-supplied
// `systemPrompt` is ignored entirely — it used to be forwarded into the
// system role, letting any account holder override the guardrails. The
// persona is now built only from the verified caller's role (req.user is
// attached by the auth middleware from the stored record/token claims)
// and passed through the existing ai.service persona parameter, which
// appends it after its guardrail instructions. Guests keep the existing
// behaviour (null persona: ai.service default prompt only).
const CHAT_PERSONA_BY_ROLE = Object.freeze({
    student: 'You are assisting a signed-in ITER student. Keep answers concise and study-focused.',
    teacher: 'You are assisting a signed-in ITER teacher. Keep answers concise and classroom-focused.',
    admin: 'You are assisting a signed-in ITER administrator. Keep answers concise and operations-focused.'
});

function chatPersonaForUser(reqUser) {
    if (!reqUser || typeof reqUser !== 'object' || !(reqUser.id || reqUser.uid)) return null;
    const role = typeof reqUser.role === 'string' ? reqUser.role.trim().toLowerCase() : '';
    // Own-property check only: a plain lookup would resolve prototype keys
    // ('__proto__', 'constructor', 'toString') to inherited garbage instead
    // of the null persona unknown roles get.
    return Object.hasOwn(CHAT_PERSONA_BY_ROLE, role) ? CHAT_PERSONA_BY_ROLE[role] : null;
}

async function tryPersistAiRecord(collectionName, entry) {
    if (!isFirebaseAdminReady || !db || typeof db.collection !== 'function') {
        return false;
    }

    try {
        await db.collection(collectionName).add(entry);
        return true;
    } catch (error) {
        logAiRouteError(`Failed to persist ${collectionName}:`, error);
        return false;
    }
}

// Bound every AI-context collection read (audit F6): the loader runs on
// each AI call and previously returned every marks/attendance row for
// the student. 500 rows is far above what one student's AI context
// needs; the normalizers additionally cap at AI_CONTEXT_MAX_ROWS.
const AI_CONTEXT_LIST_LIMIT = 500;

async function loadStudentAiContext(userId) {
    const uid = String(userId || '');
    const userData = (uid ? await getRecord('users', uid) : null) || {};
    const embeddedMarksData = Array.isArray(userData.marks_data) ? userData.marks_data : [];
    const embeddedAttendanceData = Array.isArray(userData.attendance_data) ? userData.attendance_data : [];
    let coursesData = Array.isArray(userData.courses_data) ? userData.courses_data : [];

    // Precedence mirrors marks.routes.js / attendance.routes.js: teacher
    // collections first, then the portal tiers. (Previously the embedded
    // portal arrays won over newer teacher rows, so the AI context could
    // disagree with the marks page for the same student.)
    let marksData = [];
    let attendanceData = [];

    if (uid && isFirebaseAdminReady) {
        marksData = await listRecords('marks', { filters: [{ field: 'student_id', value: uid }], limit: AI_CONTEXT_LIST_LIMIT }).catch(() => []);

        const rawAttendance = await listRecords('attendance', { filters: [{ field: 'student_id', value: uid }], limit: AI_CONTEXT_LIST_LIMIT }).catch(() => []);
        if (rawAttendance.length) {
            const bySubject = new Map();
            rawAttendance.forEach((row) => {
                const subject = row.subject || row.subject_code || 'General';
                const entry = bySubject.get(subject) || { subject, present: 0, total: 0 };
                entry.total += 1;
                if (row.status === 'present' || row.status === 'late') entry.present += 1;
                bySubject.set(subject, entry);
            });
            attendanceData = Array.from(bySubject.values()).map((entry) => ({
                subject: entry.subject,
                percentage: entry.total ? (entry.present / entry.total) * 100 : 0
            }));
        }
    }

    // Embedded portal arrays on the users doc (portalData-only users are
    // resurfaced by the snapshot tier below).
    if (!marksData.length) marksData = embeddedMarksData;
    if (!attendanceData.length) attendanceData = embeddedAttendanceData;

    // Portal snapshot tier (SQL / registration-number-keyed / in-memory),
    // as in loadStudentMarks / loadStudentAttendance. This additionally
    // finds portal data stored only in a SQL snapshot or under a
    // registration-number key, which the uid-keyed reads above miss.
    // The synthetic route rows are read-only here and must never be
    // persisted: their student_id is the registration number, not the
    // users doc id the collections above are keyed by.
    //
    // SECURITY GATE (audit F5): the snapshot is keyed by the verified
    // user id only. A registration number is passed as a lookup key ONLY
    // when it comes from the server-written portal fields on the
    // caller's own user doc (portalRegistrationNumberOf) — never from
    // token claims or the top-level registration_number field, which
    // open registration writes from unverified client input (an attacker
    // registering a victim's registration number would otherwise be
    // handed the victim's SQL/memory snapshot). The returned snapshot is
    // then post-validated, because the SQL tier matches
    // `user_id = $1 OR registration_number = $1` for the same key — even
    // a user-id-only call whose uid IS a claimed registration number can
    // return another user's row. Accepted snapshots: a Firestore hit on
    // the caller's own doc, or any tier whose registration number
    // matches the verified portal marker. Registration-keyed snapshot
    // users without that marker on their user doc lose AI context from
    // this tier (their marks/attendance pages use their own paths and
    // are unaffected).
    if ((!marksData.length || !attendanceData.length || !coursesData.length) && uid) {
        const verifiedPortalRegNumber = portalRegistrationNumberOf(userData);
        const snapshot = await getPortalSnapshotForUser({
            userId: uid,
            registrationNumber: verifiedPortalRegNumber
        }).catch(() => null);
        const isOwnSnapshotDoc = Boolean(
            snapshot && snapshot.source === 'firestore' && String(snapshot.userId || '') === uid
        );
        const matchesVerifiedReg = Boolean(
            verifiedPortalRegNumber && snapshotRegNumbersOf(snapshot).includes(verifiedPortalRegNumber)
        );
        if (snapshot && (isOwnSnapshotDoc || matchesVerifiedReg)) {
            if (!marksData.length) {
                marksData = buildMarksRouteData(snapshot && snapshot.normalizedData).marks || [];
            }
            if (!attendanceData.length) {
                attendanceData = buildAttendanceRouteData(snapshot && snapshot.normalizedData).summary || [];
            }
            if (!coursesData.length && snapshot && snapshot.normalizedData && Array.isArray(snapshot.normalizedData.subjects)) {
                coursesData = snapshot.normalizedData.subjects;
            }
        }
    }

    return {
        userData,
        marksData,
        attendanceData,
        coursesData
    };
}

/**
 * @route   POST /api/ai/study-plan
 * @desc    Generate personalized study plan
 * @access  Private
 */
router.post('/study-plan', verifyToken, expensiveAiLimiter, async (req, res) => {
    try {
        const userId = req.user.id || req.user.uid;

        // preferences is interpolated into the LLM prompt: accept only a
        // plain object with a numeric studyHours and a short text label.
        const rawPreferences = req.body ? req.body.preferences : undefined;
        const preferences = {
            studyHours: 4,
            preferredTime: 'morning'
        };
        if (rawPreferences !== undefined && rawPreferences !== null) {
            if (typeof rawPreferences !== 'object' || Array.isArray(rawPreferences)) {
                return res.status(400).json({ success: false, message: 'preferences must be an object' });
            }
            if (rawPreferences.studyHours !== undefined && rawPreferences.studyHours !== null && rawPreferences.studyHours !== '') {
                const studyHours = parseStrictDecimal(rawPreferences.studyHours);
                if (studyHours === null || studyHours < 0 || studyHours > 24) {
                    return res.status(400).json({ success: false, message: 'preferences.studyHours must be a number between 0 and 24' });
                }
                preferences.studyHours = studyHours;
            }
            if (rawPreferences.preferredTime !== undefined && rawPreferences.preferredTime !== null && rawPreferences.preferredTime !== '') {
                if (typeof rawPreferences.preferredTime !== 'string' || rawPreferences.preferredTime.length > 50) {
                    return res.status(400).json({ success: false, message: 'preferences.preferredTime must be short text' });
                }
                preferences.preferredTime = rawPreferences.preferredTime;
            }
        }

        const { marksData, attendanceData, coursesData } = await loadStudentAiContext(userId);

        let subjectNames = coursesData.map(subjectNameOf).filter(Boolean);
        if (!subjectNames.length) {
            subjectNames = [...new Set([...marksData, ...attendanceData]
                .map((row) => subjectNameOf(row)).filter(Boolean))];
        }
        // Same volume bound as the normalizers: course/snapshot subject
        // lists are DB-derived and interpolate into the study-plan prompt.
        subjectNames = subjectNames.slice(0, AI_CONTEXT_MAX_ROWS).map(capAiContextSubject);

        const studentData = {
            subjects: subjectNames,
            attendance: normalizeAttendanceForAi(attendanceData),
            marks: normalizeMarksForAi(marksData),
            preferences
        };
        
        const studyPlan = sanitizeProviderOutput(await aiService.generateStudyPlan(studentData));

        // Persist study plan best-effort when Firebase is initialized
        await tryPersistAiRecord('study_plans', {
            user_id: userId,
            plan_data: studyPlan,
            created_at: new Date()
        });

        // Provenance passthrough: the service stamps source:'ai'|'fallback'
        // on the plan itself (sanitizeProviderOutput preserves it); mirror
        // the whitelisted token at envelope level like the study endpoints.
        const studyPlanSource = studyPlan && (studyPlan.source === 'ai' || studyPlan.source === 'fallback')
            ? studyPlan.source : undefined;
        res.json({
            success: true,
            studyPlan,
            ...(studyPlanSource ? { source: studyPlanSource } : {}),
            message: 'Study plan generated successfully'
        });
    } catch (error) {
        logAiRouteError('Study plan generation error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to generate study plan',
            error: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

/**
 * @route   GET /api/ai/recommendations
 * @desc    Get personalized subject recommendations
 * @access  Private
 */
router.get('/recommendations', verifyToken, async (req, res) => {
    try {
        const userId = req.user.id || req.user.uid;
        const { marksData, attendanceData } = await loadStudentAiContext(userId);

        const recommendations = await aiService.getSubjectRecommendations(
            normalizeMarksForAi(marksData),
            normalizeAttendanceForAi(attendanceData)
        );
        
        res.json({
            success: true,
            recommendations
        });
    } catch (error) {
        logAiRouteError('Recommendations error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to get recommendations'
        });
    }
});

/**
 * @route   POST /api/ai/chat
 * @desc    AI chatbot for student questions
 * @access  Public (authentication optional)
 */
router.post('/chat', optionalAuth, guestChatLimiter, authChatLimiter, async (req, res) => {
    try {
        // Accept both 'message' (primary) and 'question' (fallback for backward compatibility)
        const body = req.body || {};
        const { message, question, context } = body;
        // body.systemPrompt is NEVER read or forwarded (audit F1): it used
        // to land inside the system role for signed-in users, letting any
        // account holder override the guardrails. The persona passed to
        // ai.service is derived server-side from the verified caller's
        // role instead (guests: null, the existing guest behaviour).
        const systemPrompt = chatPersonaForUser(req.user);
        const userMessage = message || question;
        
        // Validate input - check for empty/whitespace-only strings
        if (!userMessage || typeof userMessage !== 'string' || userMessage.trim() === '') {
            return res.status(400).json({
                success: false,
                message: 'Message is required'
            });
        }

        // Length caps: this endpoint allows guests, so bound what can be sent.
        if (userMessage.length > 2000) {
            return res.status(400).json({
                success: false,
                message: 'Message must be 2000 characters or fewer'
            });
        }
        // The length caps only work on strings: an array or object here would be
        // interpolated into the prompt unbounded (guests included). The
        // client-supplied systemPrompt is ignored entirely (see above), so
        // only context is validated.
        if (context !== undefined && context !== null && typeof context !== 'string') {
            return res.status(400).json({ success: false, message: 'Context must be text' });
        }
        if (typeof context === 'string' && context.length > 1000) {
            return res.status(400).json({
                success: false,
                message: 'Context must be 1000 characters or fewer'
            });
        }

        if (!aiService.isAvailable()) {
            // Generic message for every caller (audit F12): provider/env
            // configuration state belongs in server logs only, never in
            // API responses. Admins additionally get the (auth-gated)
            // diagnostics path.
            logAiRouteError('AI chat provider unavailable', { message: 'No AI provider is configured', statusCode: 503 });
            return res.status(503).json({
                success: false,
                code: 'AI_PROVIDER_UNAVAILABLE',
                message: 'The AI assistant is temporarily unavailable. Please try again later.',
                ...(req.user && req.user.role === 'admin' ? { diagnosticsPath: '/api/health/ai-service' } : {})
            });
        }
        
        const rawResponse = await aiService.answerQuestion(
            userMessage,
            context || '',
            systemPrompt || null
        );
        // Plain-text reply: keep legitimate markup/code, but invisible
        // bidi/control characters must not reach the client or the chat log.
        const response = typeof rawResponse === 'string' ? stripControlAndBidi(rawResponse) : rawResponse;

        // Never report an empty completion as a successful assistant reply
        // (ai.service already guards this; keep the route honest regardless).
        if (typeof response !== 'string' || !response.trim()) {
            return res.status(503).json({
                success: false,
                code: 'AI_PROVIDER_UNAVAILABLE',
                message: 'The AI assistant is temporarily unavailable. Please try again later.'
            });
        }

        // Log chat interaction to Firestore (optional, only if user is authenticated)
        if (req.user && (req.user.id || req.user.uid)) {
            await tryPersistAiRecord('ai_chat_logs', {
                user_id: req.user.id || req.user.uid,
                question: userMessage,
                answer: response,
                created_at: new Date()
            });
        }
        
        // Return response in expected format
        res.json({
            success: true,
            data: {
                role: 'assistant',
                content: response
            },
            response: response,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        logAiRouteError('AI chat error:', error);
        if (error.code === 'AI_PROVIDER_UNAVAILABLE') {
            return res.status(503).json({
                success: false,
                code: 'AI_PROVIDER_UNAVAILABLE',
                message: 'The AI assistant is temporarily unavailable. Please try again later.'
            });
        }
        res.status(500).json({
            success: false,
            message: 'Failed to process your request. Please try again.',
            error: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

/**
 * @route   POST /api/ai/assignment-feedback
 * @desc    Get AI feedback on assignment
 * @access  Private
 */
router.post('/assignment-feedback', verifyToken, expensiveAiLimiter, async (req, res) => {
    try {
        const { assignmentText, rubric } = req.body || {};

        if (!assignmentText || typeof assignmentText !== 'string' || assignmentText.trim() === '') {
            return res.status(400).json({
                success: false,
                message: 'Assignment text is required'
            });
        }
        if (assignmentText.length > 20000) {
            return res.status(400).json({
                success: false,
                message: 'Assignment text must be 20000 characters or fewer'
            });
        }
        if (rubric !== undefined && rubric !== null && (typeof rubric !== 'string' || rubric.length > 2000)) {
            return res.status(400).json({
                success: false,
                message: 'Rubric must be text of 2000 characters or fewer'
            });
        }

        const feedback = sanitizeProviderOutput(await aiService.generateAssignmentFeedback(assignmentText, rubric));

        // Provenance passthrough (see study-plan): feedback.source already
        // survives sanitization; mirror the whitelisted token at envelope level.
        const feedbackSource = feedback && (feedback.source === 'ai' || feedback.source === 'fallback')
            ? feedback.source : undefined;
        res.json({
            success: true,
            feedback,
            ...(feedbackSource ? { source: feedbackSource } : {})
        });
    } catch (error) {
        logAiRouteError('Assignment feedback error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to generate feedback'
        });
    }
});

/**
 * @route   POST /api/ai/summarize-notes
 * @desc    Summarize study notes (AI, with deterministic offline fallback)
 * @access  Private
 */
router.post('/summarize-notes', verifyToken, expensiveAiLimiter, async (req, res) => {
    try {
        const { value, error } = parseStudyNotesBody(req.body);
        if (error) return res.status(400).json({ success: false, message: error });

        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        let maxSentences = 5;
        if (body.maxSentences !== undefined && body.maxSentences !== null && body.maxSentences !== '') {
            maxSentences = parseStrictInteger(body.maxSentences);
            if (maxSentences === null || maxSentences < 1 || maxSentences > 10) {
                return res.status(400).json({ success: false, message: 'maxSentences must be an integer between 1 and 10' });
            }
        }
        const style = (body.style === undefined || body.style === null || body.style === '') ? 'brief' : body.style;
        if (!['brief', 'detailed'].includes(style)) {
            return res.status(400).json({ success: false, message: 'style must be brief or detailed' });
        }

        const { data, source } = await aiService.summarizeNotes({ ...value, maxSentences, style });
        return res.json({ success: true, data, source });
    } catch (err) {
        logAiRouteError('Summarize notes error:', err);
        return res.status(err.statusCode || 500).json({ success: false, message: 'Failed to summarize notes' });
    }
});

/**
 * @route   POST /api/ai/flashcards
 * @desc    Generate flashcards from study notes (AI, with deterministic offline fallback)
 * @access  Private
 */
router.post('/flashcards', verifyToken, expensiveAiLimiter, async (req, res) => {
    try {
        const { value, error } = parseStudyNotesBody(req.body, { countField: true });
        if (error) return res.status(400).json({ success: false, message: error });
        const { data, source } = await aiService.generateFlashcards(value);
        return res.json({ success: true, data, source });
    } catch (err) {
        logAiRouteError('Flashcards error:', err);
        return res.status(err.statusCode || 500).json({ success: false, message: 'Failed to generate flashcards' });
    }
});

/**
 * @route   POST /api/ai/practice-questions
 * @desc    Generate practice questions from study notes (AI, with deterministic offline fallback)
 * @access  Private
 */
router.post('/practice-questions', verifyToken, expensiveAiLimiter, async (req, res) => {
    try {
        const { value, error } = parseStudyNotesBody(req.body, { countField: true });
        if (error) return res.status(400).json({ success: false, message: error });
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        const type = (body.type === undefined || body.type === null || body.type === '') ? 'mixed' : body.type;
        if (!['mcq', 'short', 'mixed'].includes(type)) {
            return res.status(400).json({ success: false, message: 'type must be mcq, short or mixed' });
        }
        const { data, source } = await aiService.generatePracticeQuestions({ ...value, type });
        return res.json({ success: true, data, source });
    } catch (err) {
        logAiRouteError('Practice questions error:', err);
        return res.status(err.statusCode || 500).json({ success: false, message: 'Failed to generate practice questions' });
    }
});

/**
 * @route   POST /api/ai/attendance-question
 * @desc    "Can I miss tomorrow's classes?" — deterministic planner answer (no LLM)
 * @access  Private
 */
router.post('/attendance-question', verifyToken, async (req, res) => {
    try {
        const input = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

        const attended = parseAttendanceCount(input.attended, 'attended');
        if (attended.error) return res.status(400).json({ success: false, message: attended.error });
        const held = parseAttendanceCount(input.held, 'held');
        if (held.error) return res.status(400).json({ success: false, message: held.error });
        if (attended.value > held.value) {
            return res.status(400).json({ success: false, message: 'attended cannot be greater than held' });
        }

        let targetPercent = 75;
        if (input.targetPercent !== undefined && input.targetPercent !== null && input.targetPercent !== '') {
            const parsedTarget = parseAttendanceTargetPercent(input.targetPercent);
            if (parsedTarget.error) return res.status(400).json({ success: false, message: parsedTarget.error });
            targetPercent = parsedTarget.value;
        }

        // Cheap deterministic compute: deliberately no expensiveAiLimiter
        // (same treatment as predict-performance / recommendations).
        const data = computeAttendanceAnswer({
            attended: attended.value,
            held: held.value,
            targetPercent
        });
        return res.json({ success: true, data, source: 'deterministic' });
    } catch (error) {
        logAiRouteError('Attendance question error:', error);
        return res.status(500).json({ success: false, message: 'Failed to answer attendance question' });
    }
});

/**
 * @route   GET /api/ai/study-plans/history
 * @desc    Get user's study plan history
 * @access  Private
 */
router.get('/study-plans/history', verifyToken, async (req, res) => {
    try {
        const userId = req.user.id || req.user.uid;
        
        // Fetch from Firestore
        // listRecords falls back to an in-memory sort when the composite index
        // (user_id + created_at) has not been created, instead of failing with a 500.
        const planRows = await listRecords('study_plans', {
            filters: [{ field: 'user_id', value: String(userId) }],
            orderBy: [{ field: 'created_at', direction: 'desc' }],
            limit: 10
        });

        const plans = planRows.map(row => ({
            id: row.id,
            plan: row.plan_data === undefined ? undefined : sanitizeProviderOutput(row.plan_data),
            createdAt: row.created_at
        }));
        
        res.json({
            success: true,
            plans
        });
    } catch (error) {
        logAiRouteError('Study plan history error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch study plan history'
        });
    }
});

/**
 * @route   POST /api/ai/predict-performance
 * @desc    ML-based exam performance prediction
 * @access  Private
 */
router.post('/predict-performance', verifyToken, expensiveAiLimiter, async (req, res) => {
    try {
        const userId = req.user.id || req.user.uid;
        const body = req.body || {};
        const { studyHours, customData } = body;

        // studyHours feeds the prediction maths: accept a plain number of hours/day only.
        let hoursPerDay = 4;
        if (studyHours !== undefined && studyHours !== null && studyHours !== '') {
            hoursPerDay = parseStrictDecimal(studyHours);
            if (hoursPerDay === null || hoursPerDay < 0 || hoursPerDay > 24) {
                return res.status(400).json({ success: false, message: 'studyHours must be a number between 0 and 24' });
            }
        }
        
        const { marksData, attendanceData, userData } = await loadStudentAiContext(userId);
        const assignmentsData = userData.assignments_data || {};

        // Calculate weak subjects (unknown percentages are excluded, not 0%)
        const normalizedMarks = normalizeMarksForAi(marksData);
        const weakSubjects = normalizedMarks
            .filter(m => m.percentage < 60)
            .map(m => m.subject);

        const studentData = {
            marks: normalizedMarks,
            attendance: normalizeAttendanceForAi(attendanceData),
            assignments: assignmentsData,
            studyHours: hoursPerDay,
            weakSubjects,
            ...sanitizeCustomData(customData)
        };
        // sanitizeCustomData is allowlisted and never carries studyHours, so
        // the validated hoursPerDay above always wins.

        // Empty-context honesty: with no marks, attendance or assignment
        // data, ai.service would score the study-hours component alone
        // (4h/day -> studyScore 100) and report Excellent/A+ at 25%
        // confidence. Answer with the service's own Insufficient Data shape
        // instead of a fabricated top grade.
        const assignmentsPresent = Boolean(
            studentData.assignments
            && typeof studentData.assignments === 'object'
            && Number(studentData.assignments.total) > 0
        );
        let prediction;
        if (!studentData.marks.length && !studentData.attendance.length && !assignmentsPresent) {
            prediction = {
                predictedScore: 0,
                predictedGrade: 'N/A',
                category: 'Insufficient Data',
                confidence: 0,
                factors: {},
                recommendations: ['Not enough data available for prediction. Continue studying and tracking your progress.'],
                improvementPotential: 0,
                riskLevel: 'unknown'
            };
        } else {
            prediction = await aiService.predictExamPerformance(studentData);
        }
        
        // Log prediction best-effort when Firebase is initialized
        await tryPersistAiRecord('performance_predictions', {
            user_id: userId,
            prediction,
            input_data: studentData,
            created_at: new Date()
        });
        
        res.json({
            success: true,
            prediction,
            message: 'Performance prediction generated successfully'
        });
    } catch (error) {
        logAiRouteError('Performance prediction error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to predict performance',
            error: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

/**
 * @route   POST /api/ai/tutor-recommendations
 * @desc    Get personalized AI tutor recommendations
 * @access  Private
 */
router.post('/tutor-recommendations', verifyToken, expensiveAiLimiter, async (req, res) => {
    try {
        const userId = req.user.id || req.user.uid;
        const { learningStyle, goals } = req.body || {};

        // Both fields are interpolated into the LLM prompt; bound them like
        // the chat endpoint bounds its inputs.
        if (learningStyle !== undefined && learningStyle !== null
            && (typeof learningStyle !== 'string' || learningStyle.length > 500)) {
            return res.status(400).json({ success: false, message: 'learningStyle must be text of 500 characters or fewer' });
        }
        if (goals !== undefined && goals !== null
            && (typeof goals !== 'string' || goals.length > 1000)) {
            return res.status(400).json({ success: false, message: 'goals must be text of 1000 characters or fewer' });
        }

        const { marksData, attendanceData } = await loadStudentAiContext(userId);

        // Averages run over known percentages only: rows with an unknown
        // (null) percentage are excluded instead of dragging it down as 0%.
        const normalizedMarks = normalizeMarksForAi(marksData);
        const normalizedAttendance = normalizeAttendanceForAi(attendanceData);

        const avgMarks = normalizedMarks.length > 0
            ? normalizedMarks.reduce((sum, m) => sum + m.percentage, 0) / normalizedMarks.length
            : 0;

        const avgAttendance = normalizedAttendance.length > 0
            ? normalizedAttendance.reduce((sum, a) => sum + a.percentage, 0) / normalizedAttendance.length
            : 0;

        const weakSubjects = normalizedMarks
            .filter(m => m.percentage < 60)
            .map(m => m.subject);

        const strongSubjects = normalizedMarks
            .filter(m => m.percentage >= 80)
            .map(m => m.subject);
        
        const studentProfile = {
            marks: { average: avgMarks },
            attendance: { average: avgAttendance },
            weakSubjects,
            strongSubjects,
            learningStyle: learningStyle || 'visual',
            goals: goals || 'Improve overall academic performance'
        };
        
        const recommendations = sanitizeProviderOutput(await aiService.getPersonalizedTutorRecommendations(studentProfile));
        
        // Save recommendations best-effort when Firebase is initialized
        await tryPersistAiRecord('tutor_recommendations', {
            user_id: userId,
            recommendations,
            profile: studentProfile,
            created_at: new Date()
        });

        // Provenance passthrough (see study-plan): recommendations.source
        // already survives sanitization; mirror the whitelisted token at
        // envelope level.
        const recommendationsSource = recommendations
            && (recommendations.source === 'ai' || recommendations.source === 'fallback')
            ? recommendations.source : undefined;
        res.json({
            success: true,
            recommendations,
            ...(recommendationsSource ? { source: recommendationsSource } : {}),
            message: 'Personalized recommendations generated successfully'
        });
    } catch (error) {
        logAiRouteError('Tutor recommendations error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to generate recommendations',
            error: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

/**
 * @route   GET /api/ai/predictions/history
 * @desc    Get user's prediction history
 * @access  Private
 */
router.get('/predictions/history', verifyToken, async (req, res) => {
    try {
        const userId = req.user.id || req.user.uid;
        
        const predictionRows = await listRecords('performance_predictions', {
            filters: [{ field: 'user_id', value: String(userId) }],
            orderBy: [{ field: 'created_at', direction: 'desc' }],
            limit: 10
        });

        const predictions = predictionRows.map(row => ({
            id: row.id,
            prediction: row.prediction,
            createdAt: row.created_at
        }));
        
        res.json({
            success: true,
            predictions
        });
    } catch (error) {
        logAiRouteError('Prediction history error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch prediction history'
        });
    }
});

module.exports = router;
