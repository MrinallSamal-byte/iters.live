const express = require('express');
const router = express.Router();
const { verifyToken, optionalAuth } = require('../middleware/auth');
const aiService = require('../services/ai.service');
const { db, isFirebaseAdminReady } = require('../database/firebase');
const { listRecords } = require('../services/firebase-data.service');
const rateLimit = require('express-rate-limit');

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

async function tryLogAiChat(entry) {
    if (!isFirebaseAdminReady || !db || typeof db.collection !== 'function') {
        return false;
    }

    try {
        await db.collection('ai_chat_logs').add(entry);
        return true;
    } catch (error) {
        console.error('Failed to log chat:', error);
        return false;
    }
}

/**
 * @route   POST /api/ai/study-plan
 * @desc    Generate personalized study plan
 * @access  Private
 */
router.post('/study-plan', verifyToken, async (req, res) => {
    try {
        const userId = req.user.id || req.user.uid;
        
        // Fetch student data from Firestore
        const userDoc = await db.collection('users').doc(userId).get();
        const userData = userDoc.exists ? userDoc.data() : {};
        
        // Extract data from user document
        const marksData = userData.marks_data || [];
        const attendanceData = userData.attendance_data || [];
        const coursesData = userData.courses_data || [];
        
        const studentData = {
            subjects: coursesData.map(c => c.name || c.subject).filter(Boolean),
            attendance: attendanceData.map(a => ({
                subject: a.subject,
                percentage: parseFloat(a.percentage) || 0
            })),
            marks: marksData.map(m => ({
                subject: m.subject,
                percentage: m.marks ? (parseFloat(m.marks) / (parseFloat(m.total_marks) || 100)) * 100 : 0
            })),
            preferences: req.body.preferences || {
                studyHours: 4,
                preferredTime: 'morning'
            }
        };
        
        const studyPlan = await aiService.generateStudyPlan(studentData);
        
        // Save study plan to Firestore
        await db.collection('study_plans').add({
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
        
        // Fetch student data from Firestore
        const userDoc = await db.collection('users').doc(userId).get();
        const userData = userDoc.exists ? userDoc.data() : {};
        
        const marksData = userData.marks_data || [];
        const attendanceData = userData.attendance_data || [];
        
        const recommendations = await aiService.getSubjectRecommendations(
            marksData.map(m => ({ 
                subject: m.subject, 
                percentage: m.marks ? (parseFloat(m.marks) / (parseFloat(m.total_marks) || 100)) * 100 : 0 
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
router.post('/chat', optionalAuth, guestChatLimiter, async (req, res) => {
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
        
        // Log chat interaction to Firestore (optional, only if user is authenticated)
        if (req.user && (req.user.id || req.user.uid)) {
            await tryLogAiChat({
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
router.post('/assignment-feedback', verifyToken, async (req, res) => {
    try {
        const { assignmentText, rubric } = req.body;
        
        if (!assignmentText) {
            return res.status(400).json({
                success: false,
                message: 'Assignment text is required'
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
        
        // Fetch student data from Firestore
        const userDoc = await db.collection('users').doc(userId).get();
        const userData = userDoc.exists ? userDoc.data() : {};
        
        const marksData = userData.marks_data || [];
        const attendanceData = userData.attendance_data || [];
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
        
        // Log prediction to Firestore
        await db.collection('performance_predictions').add({
            user_id: userId,
            prediction,
            input_data: studentData,
            created_at: new Date()
        }).catch(err => console.error('Failed to log prediction:', err));
        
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
router.post('/tutor-recommendations', verifyToken, async (req, res) => {
    try {
        const userId = req.user.id || req.user.uid;
        const { learningStyle, goals } = req.body;
        
        // Fetch student data from Firestore
        const userDoc = await db.collection('users').doc(userId).get();
        const userData = userDoc.exists ? userDoc.data() : {};
        
        const marksData = userData.marks_data || [];
        const attendanceData = userData.attendance_data || [];
        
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
        
        // Save recommendations to Firestore
        await db.collection('tutor_recommendations').add({
            user_id: userId,
            recommendations,
            profile: studentProfile,
            created_at: new Date()
        }).catch(err => console.error('Failed to save recommendations:', err));
        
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
