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
// tutor recommendations). Recommendations/predictions are local computation
// and stay on the global limiter only.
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
 * Normalize marks rows to the [{subject, percentage}] shape ai.service
 * consumes, dropping rows whose percentage is unknown (null) instead of
 * passing them through as a false 0%.
 */
function normalizeMarksForAi(marksData) {
    const normalized = [];
    for (const item of Array.isArray(marksData) ? marksData : []) {
        const percentage = calculatePercentage(item);
        if (percentage === null) continue;
        normalized.push({ subject: subjectNameOf(item), percentage });
    }
    return normalized;
}

/**
 * Normalize attendance rows to [{subject, percentage}], dropping rows
 * with an unknown (null) percentage instead of coercing them to 0%.
 */
function normalizeAttendanceForAi(attendanceData) {
    const normalized = [];
    for (const item of Array.isArray(attendanceData) ? attendanceData : []) {
        const percentage = pctOf(item && item.percentage);
        if (percentage === null) continue;
        normalized.push({ subject: subjectNameOf(item), percentage });
    }
    return normalized;
}

/**
 * customData is spread over the prediction input for what-if scenarios,
 * but raw client marks entries ({marks_obtained, ...}) would otherwise
 * reach ai.service, which reads only .percentage and would score them a
 * present-but-zero 0%. Run marks/attendance entries through the same
 * normalization as server-loaded data; non-array values are dropped.
 */
function sanitizeCustomData(customData) {
    if (!customData || typeof customData !== 'object' || Array.isArray(customData)) return {};
    const { marks, attendance, ...rest } = customData;
    const safe = { ...rest };
    if (Array.isArray(marks)) safe.marks = normalizeMarksForAi(marks);
    if (Array.isArray(attendance)) safe.attendance = normalizeAttendanceForAi(attendance);
    return safe;
}

/**
 * Registration number as carried on req.user (absent when the users doc
 * id already is the registration number). The portal snapshot tier is
 * keyed by registration number, so the loader needs it alongside the
 * users doc id.
 */
function registrationNumberOf(reqUser) {
    if (!reqUser || typeof reqUser !== 'object') return undefined;
    return reqUser.registration_number || reqUser.portalRegistrationNumber || reqUser.registrationNumber || undefined;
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
        const count = input.count === undefined || input.count === null ? 10 : Number(input.count);
        if (!Number.isInteger(count) || count < 1 || count > 20) {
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

async function tryPersistAiRecord(collectionName, entry) {
    if (!isFirebaseAdminReady || !db || typeof db.collection !== 'function') {
        return false;
    }

    try {
        await db.collection(collectionName).add(entry);
        return true;
    } catch (error) {
        console.error(`Failed to persist ${collectionName}:`, error);
        return false;
    }
}

async function loadStudentAiContext(userId, registrationNumber) {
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
        marksData = await listRecords('marks', { filters: [{ field: 'student_id', value: uid }] }).catch(() => []);

        const rawAttendance = await listRecords('attendance', { filters: [{ field: 'student_id', value: uid }] }).catch(() => []);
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
    if ((!marksData.length || !attendanceData.length || !coursesData.length) && (uid || registrationNumber)) {
        const regNumber = registrationNumber
            || userData.registration_number
            || userData.portalRegistrationNumber
            || (userData.profile && (userData.profile.registrationNumber || userData.profile.registration_number))
            || (userData.portalData && userData.portalData.profile && userData.portalData.profile.registrationNumber)
            || undefined;
        const snapshot = await getPortalSnapshotForUser({
            userId: uid || undefined,
            registrationNumber: regNumber
        }).catch(() => null);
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
                const studyHours = Number(rawPreferences.studyHours);
                if (!Number.isFinite(studyHours) || studyHours < 0 || studyHours > 24) {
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

        const { marksData, attendanceData, coursesData } = await loadStudentAiContext(userId, registrationNumberOf(req.user));

        let subjectNames = coursesData.map(subjectNameOf).filter(Boolean);
        if (!subjectNames.length) {
            subjectNames = [...new Set([...marksData, ...attendanceData]
                .map((row) => subjectNameOf(row)).filter(Boolean))];
        }

        const studentData = {
            subjects: subjectNames,
            attendance: normalizeAttendanceForAi(attendanceData),
            marks: normalizeMarksForAi(marksData),
            preferences
        };
        
        const studyPlan = await aiService.generateStudyPlan(studentData);
        
        // Persist study plan best-effort when Firebase is initialized
        await tryPersistAiRecord('study_plans', {
            user_id: userId,
            plan_data: studyPlan,
            created_at: new Date()
        });
        
        res.json({
            success: true,
            studyPlan,
            message: 'Study plan generated successfully'
        });
    } catch (error) {
        console.error('Study plan generation error:', error);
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
        const { marksData, attendanceData } = await loadStudentAiContext(userId, registrationNumberOf(req.user));

        const recommendations = await aiService.getSubjectRecommendations(
            normalizeMarksForAi(marksData),
            normalizeAttendanceForAi(attendanceData)
        );
        
        res.json({
            success: true,
            recommendations
        });
    } catch (error) {
        console.error('Recommendations error:', error);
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
        // Guests may not supply their own system prompt (guardrail override / free LLM proxy).
        const isSignedIn = Boolean(req.user && (req.user.id || req.user.uid));
        const systemPrompt = isSignedIn ? body.systemPrompt : null;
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
        // interpolated into the prompt unbounded (guests included).
        for (const [label, value] of [['Context', context], ['System prompt', systemPrompt]]) {
            if (value !== undefined && value !== null && typeof value !== 'string') {
                return res.status(400).json({ success: false, message: `${label} must be text` });
            }
        }
        if (typeof context === 'string' && context.length > 1000) {
            return res.status(400).json({
                success: false,
                message: 'Context must be 1000 characters or fewer'
            });
        }
        if (typeof systemPrompt === 'string' && systemPrompt.length > 1000) {
            return res.status(400).json({
                success: false,
                message: 'System prompt must be 1000 characters or fewer'
            });
        }
        
        if (!aiService.isAvailable()) {
            return res.status(503).json({
                success: false,
                code: 'AI_PROVIDER_UNAVAILABLE',
                message: 'AI service is currently unavailable. Please configure OPENROUTER_API_KEY or GEMINI_API_KEY.',
                diagnosticsPath: '/api/health/ai-service'
            });
        }
        
        const response = await aiService.answerQuestion(
            userMessage,
            context || '',
            systemPrompt || null
        );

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
        console.error('AI chat error:', error);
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

        const feedback = await aiService.generateAssignmentFeedback(assignmentText, rubric);
        
        res.json({
            success: true,
            feedback
        });
    } catch (error) {
        console.error('Assignment feedback error:', error);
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
            maxSentences = Number(body.maxSentences);
            if (!Number.isInteger(maxSentences) || maxSentences < 1 || maxSentences > 10) {
                return res.status(400).json({ success: false, message: 'maxSentences must be an integer between 1 and 10' });
            }
        }
        const style = body.style || 'brief';
        if (!['brief', 'detailed'].includes(style)) {
            return res.status(400).json({ success: false, message: 'style must be brief or detailed' });
        }

        const { data, source } = await aiService.summarizeNotes({ ...value, maxSentences, style });
        return res.json({ success: true, data, source });
    } catch (err) {
        console.error('Summarize notes error:', err);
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
        console.error('Flashcards error:', err);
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
        const type = body.type || 'mixed';
        if (!['mcq', 'short', 'mixed'].includes(type)) {
            return res.status(400).json({ success: false, message: 'type must be mcq, short or mixed' });
        }
        const { data, source } = await aiService.generatePracticeQuestions({ ...value, type });
        return res.json({ success: true, data, source });
    } catch (err) {
        console.error('Practice questions error:', err);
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
        console.error('Attendance question error:', error);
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
            plan: row.plan_data,
            createdAt: row.created_at
        }));
        
        res.json({
            success: true,
            plans
        });
    } catch (error) {
        console.error('Study plan history error:', error);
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
router.post('/predict-performance', verifyToken, async (req, res) => {
    try {
        const userId = req.user.id || req.user.uid;
        const body = req.body || {};
        const { studyHours, customData } = body;

        // studyHours feeds the prediction maths: accept a plain number of hours/day only.
        let hoursPerDay = 4;
        if (studyHours !== undefined && studyHours !== null && studyHours !== '') {
            hoursPerDay = Number(studyHours);
            if (!Number.isFinite(hoursPerDay) || hoursPerDay < 0 || hoursPerDay > 24) {
                return res.status(400).json({ success: false, message: 'studyHours must be a number between 0 and 24' });
            }
        }
        
        const { marksData, attendanceData, userData } = await loadStudentAiContext(userId, registrationNumberOf(req.user));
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
        // customData is spread for what-if inputs but must not smuggle a bad studyHours back in.
        const customHours = Number(studentData.studyHours);
        studentData.studyHours = Number.isFinite(customHours) && customHours >= 0 && customHours <= 24 ? customHours : hoursPerDay;
        
        const prediction = await aiService.predictExamPerformance(studentData);
        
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
        console.error('Performance prediction error:', error);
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

        const { marksData, attendanceData } = await loadStudentAiContext(userId, registrationNumberOf(req.user));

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
        
        const recommendations = await aiService.getPersonalizedTutorRecommendations(studentProfile);
        
        // Save recommendations best-effort when Firebase is initialized
        await tryPersistAiRecord('tutor_recommendations', {
            user_id: userId,
            recommendations,
            profile: studentProfile,
            created_at: new Date()
        });
        
        res.json({
            success: true,
            recommendations,
            message: 'Personalized recommendations generated successfully'
        });
    } catch (error) {
        console.error('Tutor recommendations error:', error);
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
        console.error('Prediction history error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch prediction history'
        });
    }
});

module.exports = router;
