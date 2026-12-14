const express = require('express');
const router = express.Router();
const { verifyToken, optionalAuth } = require('../middleware/auth');
const aiService = require('../services/ai.service');
const { db, isFirebaseAdminReady } = require('../database/firebase');
const { getRecord, listRecords } = require('../services/firebase-data.service');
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
 * Helper function to calculate percentage from marks data
 * @param {Object} marksItem - Marks data object
 * @returns {number} Calculated percentage
 */
function calculatePercentage(marksItem) {
    if (!marksItem.marks || !marksItem.total_marks) return 0;
    return (parseFloat(marksItem.marks) / parseFloat(marksItem.total_marks)) * 100;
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

async function loadStudentAiContext(userId) {
    const uid = String(userId || '');
    const userData = (uid ? await getRecord('users', uid) : null) || {};
    let marksData = Array.isArray(userData.marks_data) ? userData.marks_data : [];
    let attendanceData = Array.isArray(userData.attendance_data) ? userData.attendance_data : [];
    const coursesData = Array.isArray(userData.courses_data) ? userData.courses_data : [];

    if (!marksData.length && uid && isFirebaseAdminReady) {
        marksData = await listRecords('marks', { filters: [{ field: 'student_id', value: uid }] }).catch(() => []);
    }

    if (!attendanceData.length && uid && isFirebaseAdminReady) {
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

        const { marksData, attendanceData, coursesData } = await loadStudentAiContext(userId);

        const studentData = {
            subjects: coursesData.map(c => c.name || c.subject).filter(Boolean),
            attendance: attendanceData.map(a => ({
                subject: a.subject,
                percentage: parseFloat(a.percentage) || 0
            })),
            marks: marksData.map(m => ({
                subject: m.subject,
                percentage: calculatePercentage(m)
            })),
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
        const { marksData, attendanceData } = await loadStudentAiContext(userId);
        
        const recommendations = await aiService.getSubjectRecommendations(
            marksData.map(m => ({ 
                subject: m.subject, 
                percentage: calculatePercentage(m)
            })),
            attendanceData.map(a => ({
                subject: a.subject,
                percentage: parseFloat(a.percentage) || 0
            }))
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
        const { message, question, context } = req.body;
        // Guests may not supply their own system prompt (guardrail override / free LLM proxy).
        const isSignedIn = Boolean(req.user && (req.user.id || req.user.uid));
        const systemPrompt = isSignedIn ? req.body.systemPrompt : null;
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
        const { studyHours, customData } = req.body;

        // studyHours feeds the prediction maths: accept a plain number of hours/day only.
        let hoursPerDay = 4;
        if (studyHours !== undefined && studyHours !== null && studyHours !== '') {
            hoursPerDay = Number(studyHours);
            if (!Number.isFinite(hoursPerDay) || hoursPerDay < 0 || hoursPerDay > 24) {
                return res.status(400).json({ success: false, message: 'studyHours must be a number between 0 and 24' });
            }
        }
        
        const { marksData, attendanceData, userData } = await loadStudentAiContext(userId);
        const assignmentsData = userData.assignments_data || {};
        
        // Calculate weak subjects
        const weakSubjects = marksData
            .filter(m => calculatePercentage(m) < 60)
            .map(m => m.subject);
        
        const studentData = {
            marks: marksData.map(m => ({
                subject: m.subject,
                percentage: calculatePercentage(m)
            })),
            attendance: attendanceData.map(a => ({
                subject: a.subject,
                percentage: parseFloat(a.percentage) || 0
            })),
            assignments: assignmentsData,
            studyHours: hoursPerDay,
            weakSubjects,
            ...(customData && typeof customData === 'object' && !Array.isArray(customData) ? customData : {})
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

        const { marksData, attendanceData } = await loadStudentAiContext(userId);
        
        // Calculate averages and identify weak/strong subjects
        const avgMarks = marksData.length > 0 
            ? marksData.reduce((sum, m) => sum + calculatePercentage(m), 0) / marksData.length 
            : 0;
            
        const avgAttendance = attendanceData.length > 0
            ? attendanceData.reduce((sum, a) => sum + parseFloat(a.percentage || 0), 0) / attendanceData.length
            : 0;
        
        const weakSubjects = marksData
            .filter(m => calculatePercentage(m) < 60)
            .map(m => m.subject);
            
        const strongSubjects = marksData
            .filter(m => calculatePercentage(m) >= 80)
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
