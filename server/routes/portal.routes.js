/**
 * Portal Routes
 * API routes for portal sync operations with 3-attempt login system
 * 
 * Endpoints:
 * - POST /api/portal/login - 3-attempt login with structured response
 * - POST /api/portal/sync - Legacy sync endpoint (uses login logic)
 * - POST /api/portal/fetch - Fetch all portal data
 * - POST /api/portal/backup - Save backup to Google Drive
 * - GET /api/portal/recover - Recover data from backup or demo
 * - GET /api/portal/status - Get portal connection status
 * - GET /api/portal/data - Get stored portal data
 * - POST /api/portal/disconnect - Disconnect portal
 */
const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/auth');
const portalController = require('../controllers/portal.controller');
const rateLimit = require('express-rate-limit');
const { rateLimitKey } = require('../middleware/request-context');

// Strict limiter for credential endpoints (brute-force protection)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many portal login attempts. Please try again later.' }
});

// Per-user bounds for the scrape-driving sync/fetch endpoints, which were
// auth-only (only the coarse global /api/ limiter applied). Both limiters
// run after authMiddleware, so key on the verified req.user it attached
// (app-session and Firebase-token users alike; attachSessionUser always
// sets `id`, with uid/registration_number as fallbacks) and only fall
// back to rateLimitKey (app-session token, otherwise IP) when absent.
// Keying on rateLimitKey alone would put Firebase-token users in a shared
// IP bucket: rotating IPs would reset their budget, and one campus NAT
// would be a single bucket for all of them.
function portalRateLimitKey(req) {
  const user = req && req.user;
  const userId = user && (user.id || user.uid || user.registration_number);
  if (userId) return `user:${userId}`;
  return rateLimitKey(req);
}

// Budget rationale:
// sync (10/15min): delegates to portalLogin's 3-attempt login flow, so this
// mirrors soa importLimiter (8/15min) with headroom for legitimate retries.
// fetch (30/15min): documented as a manual "force fresh fetch" refresh, so
// it keeps the expensiveAiLimiter-sized budget; each call can still drive
// up to 3 scrape/login attempts, but 30 calls/user/15min is finite abuse
// surface vs the previous unbounded (600/15min global) budget. No in-repo
// client calls either endpoint — connect-portal.js uses /soa/* and
// /portal/demo, Android uses /portal/login — so neither bound throttles a
// current legitimate flow.
const portalSyncLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: portalRateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, status: 'RATE_LIMITED', message: 'Too many portal sync attempts. Please wait before trying again.' }
});

const portalFetchLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: portalRateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, status: 'RATE_LIMITED', message: 'Too many portal fetch attempts. Please wait before trying again.' }
});

/**
 * POST /api/portal/login
 * 3-Attempt Login System
 * 
 * Request body:
 * {
 *   "reg_number": "string",
 *   "password": "string"
 * }
 * 
 * Response (Attempt 1-2 failure):
 * { success: false, status: "AUTH_FAILED", attempt: 1, attemptsRemaining: 2, message: "..." }
 * 
 * Response (Attempt 3 failure - triggers fallback):
 * { success: true, status: "BACKUP_LOADED" | "DEMO_LOADED", data: {...}, message: "..." }
 * 
 * Response (Success):
 * { success: true, status: "SUCCESS", data: {...} }
 */
// Authentication is required: the lockout fallback returns the stored backup for
// the registration number, so it must never be reachable anonymously.
router.post('/login', loginLimiter, authMiddleware, portalController.portalLogin);

/**
 * GET /api/portal/demo
 * Get demo/sample data - ALWAYS AVAILABLE
 * This endpoint works regardless of portal feature status
 * No authentication required - returns static demo data for exploration
 */
router.get('/demo', portalController.getDemoData);

/**
 * POST /api/portal/sync
 * Sync portal data (legacy endpoint, uses login logic)
 * 
 * Request body:
 * {
 *   "reg_number": "string",
 *   "password": "string",
 *   "useDemoData": boolean (optional)
 * }
 */
// Limiter runs after auth (like SOA/AI routes): unauthenticated requests
// still get authMiddleware's 401 and never consume a user's budget.
router.post('/sync', authMiddleware, portalSyncLimiter, portalController.syncPortalData);

/**
 * POST /api/portal/fetch
 * Fetch all portal data (bypasses attempt tracking)
 * Use this when you want to force a fresh data fetch
 */
router.post('/fetch', authMiddleware, portalFetchLimiter, portalController.fetchPortalData);

/**
 * POST /api/portal/backup
 * Manually save backup to Google Drive
 * 
 * Request body:
 * {
 *   "reg_number": "string",
 *   "data": {...} (optional - if not provided, loads from Firestore)
 * }
 */
router.post('/backup', authMiddleware, portalController.saveBackup);

/**
 * GET /api/portal/recover
 * Recover data from backup or return demo data
 * 
 * Query params:
 * - reg_number: string (optional if authenticated)
 */
router.get('/recover', authMiddleware, portalController.recoverPortalData);

/**
 * POST /api/portal/load-backup
 * Load backup data from available sources (Drive, Sheets, Firestore)
 * 
 * Request body:
 * {
 *   "reg_number": "string"
 * }
 */
router.post('/load-backup', authMiddleware, portalController.loadBackupData);

/**
 * GET /api/portal/status
 * Get portal connection status
 * Requires authentication; status is always scoped to req.user
 */
router.get('/status', authMiddleware, portalController.getPortalStatus);

/**
 * GET /api/portal/data
 * Get scraped portal data for authenticated user
 */
router.get('/data', authMiddleware, portalController.getPortalData);

/**
 * POST /api/portal/disconnect
 * Disconnect portal (reset to demo data)
 */
router.post('/disconnect', authMiddleware, portalController.disconnectPortal);

module.exports = router;
