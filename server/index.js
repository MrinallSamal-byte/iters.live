require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const fs = require('fs');
const { requestId, redactUrl, rateLimitKey } = require('./middleware/request-context');
const { startReminderScheduler } = require('./services/assignment-reminders.service');

// Import routes
const authRoutes = require('./routes/auth.routes');
const userRoutes = require('./routes/user.routes');
const profileRoutes = require('./routes/profile.routes');
const admitCardRoutes = require('./routes/admitcard.routes');
const attendanceRoutes = require('./routes/attendance.routes');
const marksRoutes = require('./routes/marks.routes');
const fileRoutes = require('./routes/file.routes');
const eventRoutes = require('./routes/event.routes');
const assignmentRoutes = require('./routes/assignment.routes');
const timetableRoutes = require('./routes/timetable.routes');
const hostelRoutes = require('./routes/hostel.routes');
const adminRoutes = require('./routes/admin.routes');
const teacherRoutes = require('./routes/teacher.routes');
const analyticsRoutes = require('./routes/analytics.routes');
const notificationRoutes = require('./routes/notification.routes');
const searchRoutes = require('./routes/search.routes');
const healthRoutes = require('./routes/health.routes');
const bulkRoutes = require('./routes/bulk.routes');
const aiRoutes = require('./routes/ai.routes');
const questionBankRoutes = require('./routes/question-bank.routes');
const rubricRoutes = require('./routes/rubric.routes');
const notesRoutes = require('./routes/notes.routes');
const forumRoutes = require('./routes/forum.routes');
const pyqRoutes = require('./routes/pyq.routes');
const webRoutes = require('./routes/web.routes');
const portalRoutes = require('./routes/portal.routes');
const redirectRoutes = require('./routes/redirect.routes');
const paymentRoutes = require('./routes/payment.routes');
const soaRoutes = require('./routes/soa.routes');
const mobileRoutes = require('./routes/mobile.routes');
const clubsRoutes = require('./routes/clubs.routes');
const agendaRoutes = require('./routes/agenda.routes');
const calendarRoutes = require('./routes/calendar.routes');
const chatRoutes = require('./routes/chat.routes');

// Import utilities
const urlRouter = require('./utils/url-router.util');

// Import middleware
const errorHandler = require('./middleware/errorHandler');
const apiJsonDefault = require('./middleware/api-json-default');
const { initializeSocket } = require('./socket/socket');

const app = express();

// Correlation id first, so every log line and error response can carry it.
app.use(requestId);

// On Vercel (serverless) we must not bind ports or hold WebSocket servers.
// Socket.IO is unavailable there, so routes get a no-op emitter instead.
// Every REST feature still works; real-time push degrades to polling.
const IS_SERVERLESS = Boolean(process.env.VERCEL);

function createNoopIo() {
  const noop = function () {};
  const chainable = () => {
    const obj = { emit: noop, to: chainable, in: chainable, join: noop, leave: noop };
    return obj;
  };
  return {
    emit: noop,
    to: chainable,
    in: chainable,
    use: noop,
    on: noop,
    of: () => createNoopIo(),
    close: noop
  };
}

let server = null;
if (!IS_SERVERLESS) {
  server = http.createServer(app);
}

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  'Pragma': 'no-cache',
  'Expires': '0',
  'Surrogate-Control': 'no-store'
};

function setNoStore(res) {
  Object.entries(NO_STORE_HEADERS).forEach(([header, value]) => {
    res.setHeader(header, value);
  });
}

function sendHtmlNoStore(res, filePath, callback) {
  res.sendFile(filePath, {
    cacheControl: false,
    lastModified: false,
    headers: NO_STORE_HEADERS
  }, callback);
}

function isLocalHostname(hostname = '') {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function encodeVisiblePath(rawPath = '/') {
  return `/r/${Buffer.from(String(rawPath), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

function maybeRedirectToEncodedRoute(req, res, targetPath) {
  if (isLocalHostname(req.hostname)) {
    return false;
  }

  const queryIndex = req.originalUrl.indexOf('?');
  const query = queryIndex >= 0 ? req.originalUrl.slice(queryIndex) : '';
  res.redirect(encodeVisiblePath(`${targetPath}${query}`));
  return true;
}

// CORS origin policy — ONE whitelist shared by the HTTP cors middleware and
// Socket.IO (previously the socket had its own single-origin fallback chain
// SOCKET_CORS_ORIGIN || CLIENT_URL || localhost, which ignored
// CORS_WHITELIST/FRONTEND_URL and even honoured a '*' socket origin).
// Operator-configured origins only, exact match (no subdomain-wildcard
// logic: an entry like https://*.example.com simply never matches, which
// fails closed). A '*' entry is deliberately not honoured (see SECURITY.md):
// with credentials enabled it would reflect any origin. Trailing slashes are
// normalised because the Origin header never carries one.
const corsWhitelist = [
  ...(process.env.CORS_WHITELIST || '').split(','),
  process.env.CLIENT_URL,
  process.env.FRONTEND_URL,
  process.env.SOCKET_CORS_ORIGIN
]
  .map((entry) => (entry || '').trim().replace(/\/+$/, ''))
  .filter((entry) => Boolean(entry) && entry !== '*');

// Fail closed: non-whitelisted origins are admitted only in explicit local
// development. (The previous gate admitted any origin unless NODE_ENV was
// exactly 'production', so a deployment that did not set NODE_ENV reflected
// every Origin — including 'null' — with credentials enabled.)
function corsOrigin(origin, callback) {
  // Requests without an Origin header (curl, health checks, mobile apps,
  // same-origin) must always pass.
  if (!origin) {
    return callback(null, true);
  }
  if (corsWhitelist.includes(origin)) {
    return callback(null, true);
  }
  if (process.env.NODE_ENV === 'development') {
    return callback(null, true);
  }
  return callback(null, false);
}

// Initialize Socket.IO (skipped on Vercel - serverless functions cannot
// hold WebSocket connections; the no-op shim keeps io.emit() calls safe)
const io = IS_SERVERLESS ? createNoopIo() : socketIo(server, {
  cors: {
    origin: corsOrigin,
    methods: ['GET', 'POST'],
    credentials: true
  }
});

if (!IS_SERVERLESS) {
  initializeSocket(io);
}

// Make io accessible to routes
app.set('io', io);

// Security middleware
// CSP Stage 1A (report-only discovery) — policy per slice-csp-audit §7 Phase 1A.
// Default (CSP_MODE unset) is report-only: the header cannot break pages.
// CSP_MODE=off disables the CSP header entirely (rollback to pre-1A behaviour).
// CSP_MODE=enforce-unsafe sends the same Phase 1A directives as an enforcing
// Content-Security-Policy (inline scripts/styles still allowed, so current
// pages keep working; this is NOT the stricter Phase 1B/3 policy).
const CSP_MODE = (process.env.CSP_MODE || 'report').trim().toLowerCase();
const CSP_OFF = ['off', 'false', 'none', 'disabled', 'disable'].includes(CSP_MODE);
const CSP_ENFORCE_UNSAFE = ['enforce', 'enforce-unsafe', 'enforceunsafe'].includes(CSP_MODE);
// Any other value (including unset / 'report') stays report-only — fail safe.
app.use(helmet({
  contentSecurityPolicy: CSP_OFF ? false : {
    useDefaults: false,
    reportOnly: !CSP_ENFORCE_UNSAFE,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net', 'https://cdnjs.cloudflare.com', 'https://www.gstatic.com', 'https://apis.google.com'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:', 'blob:', 'https://api.qrserver.com', 'https://lh3.googleusercontent.com'],
      connectSrc: ["'self'", 'ws:', 'wss:', 'https://identitytoolkit.googleapis.com', 'https://securetoken.googleapis.com', 'https://www.googleapis.com'],
      frameSrc: ['https://iterslive.firebaseapp.com', 'https://accounts.google.com'],
      workerSrc: ["'self'"],
      manifestSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'self'", 'https://mrinall.dev', 'http://localhost:3000', 'http://127.0.0.1:3000'],
      reportUri: ['/api/security/csp-report']
    }
  },
  // Allow embedding strictly from mrinall.dev (enforced below via frame-ancestors).
  frameguard: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false
}));

// Enforce frame-ancestors even while CSP_MODE stays report-only so only mrinall.dev can embed.
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/') && !CSP_ENFORCE_UNSAFE) {
    res.setHeader(
      'Content-Security-Policy',
      "frame-ancestors 'self' https://mrinall.dev http://localhost:3000 http://127.0.0.1:3000"
    );
  }
  next();
});

// CORS configuration (whitelist + origin callback defined with the
// Socket.IO setup above so both transports enforce the identical policy).
app.use(cors({
  origin: corsOrigin,
  credentials: true
}));

// Trust the first proxy hop (Render/Vercel/nginx) so rate limiting keys on
// the real client IP instead of the proxy IP: each of those platforms
// terminates exactly one hop in front of this app and appends the real
// client address to X-Forwarded-For, so trusting hop 1 cannot be spoofed
// there. The exception is a deployment exposed DIRECTLY (no proxy in
// front, e.g. the app port published beside nginx): there a client-sent
// X-Forwarded-For would be believed, letting anonymous callers rotate the
// IP that rateLimitKey/audit logging see. TRUST_PROXY=false (or 0) opts out
// of proxy trust for such deployments; anything unrecognised (including
// 'true', which express-rate-limit rejects as permissive) falls back to 1.
function resolveTrustProxy() {
  const raw = (process.env.TRUST_PROXY || '').trim().toLowerCase();
  if (!raw || raw === 'true') return 1;
  if (raw === 'false' || raw === '0') return false;
  const hops = Number.parseInt(raw, 10);
  return Number.isInteger(hops) && hops > 0 ? hops : 1;
}
app.set('trust proxy', resolveTrustProxy());

// CSP report collector (Phase 1A) — POST /api/security/csp-report.
// Browsers send violation reports without credentials, so this route is
// unauthenticated by necessity. It therefore gets its own stricter controls
// instead of the user-aware global limiter below: a per-IP budget, an 8kb
// body cap (the global JSON parser allows 2mb), and allowlisted,
// query-stripped log lines. Mounted here — after helmet/CORS, before the
// global limiter/body parser and long before the SPA/404 fallbacks — so the
// route exists on every deployment path and its parser sees the
// application/csp-report and application/reports+json bodies browsers send.
// No persistence: the owner aggregates these log lines (a durable store can
// replace console.warn later without changing the wire behaviour).
// Amplification cap (adversarial M1): extractCspReports slices a batch to at
// most 10 reports per POST — an 8kb body could otherwise carry ~150 minimal
// reports and turn one unauthenticated POST into ~150 log lines, while the
// limiter above budgets requests, not reports. Logged URLs are also trimmed:
// blocked URLs keep only origin + first path segment, and a /r/<token>
// document collapses to /r, so tokens/ids carried in later path segments
// never reach the log (query/hash were already stripped).
const cspReportLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many requests, please try again later.'
});

const cspReportJsonParser = express.json({ limit: '8kb', type: () => true });

function parseCspReportBody(req, res, next) {
  cspReportJsonParser(req, res, (err) => {
    if (!err) return next();
    // Never echo err.message: body-parser syntax errors embed the input.
    const status = err.type === 'entity.too.large' || err.status === 413 ? 413 : 400;
    return res.status(status).end();
  });
}

function cspReportString(value, maxLength) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : undefined;
}

function stripCspReportQuery(value) {
  const cut = value.search(/[?#]/);
  return cut === -1 ? value : value.slice(0, cut);
}

function cspFirstPathSegment(pathname) {
  if (typeof pathname !== 'string') return undefined;
  return pathname.split('/').find((segment) => segment.length > 0);
}

function cspRedactDocumentPath(pathname) {
  // The document pathname is a page route (low sensitivity) and is needed to
  // identify which page raised the violation, so it is kept whole — query and
  // hash are already stripped by the caller. The one exception is the /r/
  // deep-link prefix: everything after it is an encoded token, which is
  // useless for CSP debugging and must not reach the log, so /r/<token>/...
  // collapses to /r (adversarial minor #12).
  if (pathname === '/r' || pathname.startsWith('/r/')) return '/r';
  if (pathname === 'r' || pathname.startsWith('r/')) return 'r';
  return pathname;
}

function cspReportDocumentPath(value) {
  const raw = cspReportString(value, 4096);
  if (!raw) return undefined;
  try {
    return cspReportString(cspRedactDocumentPath(new URL(raw).pathname), 512);
  } catch (_) {
    return cspReportString(cspRedactDocumentPath(stripCspReportQuery(raw)), 512);
  }
}

function cspReportBlockedUrl(value) {
  const raw = cspReportString(value, 4096);
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    // Only ordinary web schemes keep host; data:/blob: values can embed
    // payloads, so they collapse to their scheme.
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
      return url.protocol;
    }
    // Origin + first path segment only: later segments may carry tokens or
    // ids (/r/<base64token>, feed/payment ids) that must not reach the log.
    // url.origin also drops any username/password, and search/hash are
    // excluded by construction here.
    const segment = cspFirstPathSegment(url.pathname);
    return cspReportString(segment ? `${url.origin}/${segment}` : `${url.origin}/`, 512);
  } catch (_) {
    // Relative values and browser sentinels such as "inline": apply the same
    // first-segment collapse (a bare sentinel has no '/', so it survives).
    const path = stripCspReportQuery(raw);
    const segment = cspFirstPathSegment(path);
    if (!segment) return cspReportString(path, 512);
    return cspReportString(path.startsWith('/') ? `/${segment}` : segment, 512);
  }
}

function cspReportField(report, names) {
  for (const name of names) {
    const value = cspReportString(report[name], 4096);
    if (value) return value;
  }
  return undefined;
}

function extractCspReports(body) {
  if (Array.isArray(body)) {
    // Reporting-Endpoints (report-to): [{ type: 'csp-violation', body: { ... } }]
    // Cap: at most 10 reports per request are extracted/logged (adversarial
    // M1). Without this, one 8kb POST could carry ~150 minimal reports and
    // amplify into ~150 log lines; the per-IP limiter budgets requests, not
    // reports, so this slice is what bounds log amplification per POST.
    return body
      .filter((item) => item && item.type === 'csp-violation' && item.body && typeof item.body === 'object' && !Array.isArray(item.body))
      .map((item) => item.body)
      .slice(0, 10);
  }
  // Legacy report-uri: { 'csp-report': { ... } }
  if (body && typeof body === 'object' && body['csp-report'] && typeof body['csp-report'] === 'object' && !Array.isArray(body['csp-report'])) {
    return [body['csp-report']];
  }
  return [];
}

function handleCspReport(req, res) {
  for (const report of extractCspReports(req.body)) {
    const document = cspReportDocumentPath(cspReportField(report, ['documentURL', 'document-uri']));
    const blocked = cspReportBlockedUrl(cspReportField(report, ['blockedURL', 'blocked-uri']));
    const directive = cspReportString(cspReportField(report, ['effectiveDirective', 'violated-directive']), 200);
    const disposition = cspReportString(report.disposition, 32);
    const originalPolicy = cspReportString(cspReportField(report, ['originalPolicy', 'original-policy']), 200);

    const entry = { event: 'csp-report' };
    if (document) entry.document = document;
    if (blocked) entry.blocked = blocked;
    if (directive) entry.directive = directive;
    if (disposition) entry.disposition = disposition;
    if (originalPolicy) entry.originalPolicy = originalPolicy;

    // Recognised shape but nothing allowlisted to record: drop silently.
    if (Object.keys(entry).length > 1) {
      console.warn(JSON.stringify(entry));
    }
  }
  // Browsers ignore the response; 204 also for unknown shapes avoids noise.
  return res.status(204).end();
}

app.post('/api/security/csp-report', cspReportLimiter, parseCspReportBody, handleCspReport);

// Rate limiting
// Signed-in users are counted individually (see rateLimitKey) so a shared campus
// IP does not exhaust one common budget; anonymous traffic is counted per IP.
// The reply is JSON: the web client parses every API response as JSON and would
// otherwise show a rate-limited user an opaque "Server error (HTTP 429)".
const limiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS) || 600,
  keyGenerator: rateLimitKey,
  // Liveness/readiness probes must never be throttled. Exact paths only:
  // at this mount req.path is stripped of '/api/', so a '/health/' prefix
  // skip also exempted the authenticated /api/health/detailed,
  // /cache-stats, /ai-service and POST /refresh-views subroutes.
  skip: (req) => {
    const path = (req.originalUrl || '').split('?')[0].replace(/\/+$/, '');
    return path === '/api/health' || path === '/api/health/ready';
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests. Please wait a moment and try again.' }
});

app.use('/api/', limiter);

// Sensitive-path limiters, mounted here (after the global limiter, before
// the routers) so they bound the expensive / credential-bearing operations
// that previously had only the coarse 600-per-15-min global budget. Each
// limiter's `skip` selects exactly one method+path family on the full
// original URL, so mounting on a prefix never throttles sibling routes.
// Keying is rateLimitKey: a verified app-session token counts per user,
// everyone else (anonymous, or a Firebase ID token, which this layer has
// not verified yet) counts per IP — budgets are therefore sized for a
// shared campus NAT, with tighter per-user refinements left to per-route
// limiters after auth (see /tmp/opencode/iters-live/sec-ratelimits.md).
// All limiters use express-rate-limit's default MemoryStore: counts are
// per process instance, which on multi-instance/serverless deployments
// multiplies the effective budget by the instance count (documented in
// that report; no Redis-backed store is wired up today).
function sensitiveRequestPath(req) {
  const raw = (req.originalUrl || req.path || '').split('?')[0];
  return raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
}

function makeSensitiveLimiter({ max, message, skip, skipSuccessfulRequests = false }) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max,
    keyGenerator: rateLimitKey,
    skip,
    skipSuccessfulRequests,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message }
  });
}

// PUT /api/users/password compares the current password with bcrypt and
// had NO dedicated budget (only the 600/15-min global): a stolen or own
// session could guess passwords at 40/min. Count failures only (the
// loginLimiter precedent), so a successful change never locks anyone out.
const passwordChangeLimiter = makeSensitiveLimiter({
  max: 10,
  skipSuccessfulRequests: true,
  skip: (req) => req.method !== 'PUT' || sensitiveRequestPath(req) !== '/api/users/password',
  message: 'Too many password change attempts. Please try again later.'
});
app.use('/api/users/password', passwordChangeLimiter);

// Profile updates are cheap self-scoped writes; bound scripted churn.
const profileUpdateLimiter = makeSensitiveLimiter({
  max: 60,
  skip: (req) => req.method !== 'PUT'
    || !['/api/users/me', '/api/users/profile'].includes(sensitiveRequestPath(req)),
  message: 'Too many profile update attempts. Please try again later.'
});
app.use('/api/users', profileUpdateLimiter);

// Bulk imports parse up-to-10MB files and write many records; exports
// generate whole datasets. Both were global-only. Templates stay global.
const bulkOpsLimiter = makeSensitiveLimiter({
  max: 30,
  skip: (req) => {
    const path = sensitiveRequestPath(req);
    return !((req.method === 'POST' && [
      '/api/bulk/users/import', '/api/bulk/attendance/import', '/api/bulk/marks/import'
    ].includes(path)) || (req.method === 'GET' && path === '/api/bulk/export'));
  },
  message: 'Too many bulk import/export attempts. Please wait before trying again.'
});
app.use('/api/bulk', bulkOpsLimiter);

// File-upload endpoints (disk + parsing cost). One shared instance, so the
// budget covers all upload surfaces combined per user/IP. The profile-photo
// (5/15) and question-bank-import (20/15) routes keep their stricter
// per-route limiters and are deliberately not re-mounted here.
const uploadPathsLimiter = makeSensitiveLimiter({
  max: 60,
  skip: (req) => req.method !== 'POST' || ![
    '/api/files/upload', '/api/notes/upload', '/api/admitcard/upload',
    '/api/marks/upload', '/api/marks/upload-bulk'
  ].includes(sensitiveRequestPath(req)),
  message: 'Too many upload attempts. Please try again later.'
});
['/api/files', '/api/notes', '/api/admitcard', '/api/marks'].forEach((prefix) => {
  app.use(prefix, uploadPathsLimiter);
});

// POST /api/payments creates a payment record. The transactional claim in
// the controller stops exact duplicates, but nothing bounded record spam
// with varying keys, so create gets its own budget (reads stay global).
const paymentCreateLimiter = makeSensitiveLimiter({
  max: 30,
  skip: (req) => req.method !== 'POST' || sensitiveRequestPath(req) !== '/api/payments',
  message: 'Too many payment attempts. Please try again later.'
});
app.use('/api/payments', paymentCreateLimiter);

// Admin account creation (POST /api/admin/users) runs bcrypt + a Firebase
// Auth createUser per call. Admin-only, so this is a compromised/runaway
// admin-token circuit breaker rather than the primary control. Count all
// requests: successful creations ARE the abuse being bounded.
const adminAccountCreateLimiter = makeSensitiveLimiter({
  max: 60,
  skip: (req) => req.method !== 'POST' || sensitiveRequestPath(req) !== '/api/admin/users',
  message: 'Too many account creation attempts. Please try again later.'
});
app.use('/api/admin/users', adminAccountCreateLimiter);

// Announcement writes on both the web-admin and mobile-admin surfaces share
// one budget (same underlying content).
const adminAnnouncementLimiter = makeSensitiveLimiter({
  max: 60,
  skip: (req) => {
    if (!['POST', 'PUT', 'DELETE'].includes(req.method)) return true;
    const path = sensitiveRequestPath(req);
    return !(path === '/api/admin/announcements'
      || path.startsWith('/api/admin/announcements/')
      || path === '/api/mobile/admin/announcements');
  },
  message: 'Too many announcement attempts. Please try again later.'
});
app.use('/api/admin/announcements', adminAnnouncementLimiter);
app.use('/api/mobile/admin/announcements', adminAnnouncementLimiter);

// Calendar subscription reset rotates the feed version (a DB write that
// invalidates every outstanding link). Legitimate resets are rare.
const calendarResetLimiter = makeSensitiveLimiter({
  max: 10,
  skip: (req) => req.method !== 'POST'
    || sensitiveRequestPath(req) !== '/api/calendar.ics/subscription/reset',
  message: 'Too many calendar link reset attempts. Please try again later.'
});
app.use('/api/calendar.ics/subscription', calendarResetLimiter);

// Portal backup/load-backup/recover drive Google Drive/Sheets/Firestore
// reads and writes and had only the global budget (sync/fetch/login keep
// their tighter per-route limiters inside portal.routes.js).
const portalAuxLimiter = makeSensitiveLimiter({
  max: 30,
  skip: (req) => {
    const path = sensitiveRequestPath(req);
    return !((req.method === 'POST' && ['/api/portal/backup', '/api/portal/load-backup'].includes(path))
      || (req.method === 'GET' && path === '/api/portal/recover'));
  },
  message: 'Too many portal backup attempts. Please wait before trying again.'
});
app.use('/api/portal', portalAuxLimiter);

// Forum question/answer creation is the spam surface; upvotes/accepts are
// left to the global budget (classroom bursts click them legitimately).
const forumCreateLimiter = makeSensitiveLimiter({
  max: 60,
  skip: (req) => req.method !== 'POST' || !(
    sensitiveRequestPath(req) === '/api/forum/questions'
    || /^\/api\/forum\/questions\/[^/]+\/answers$/.test(sensitiveRequestPath(req))
  ),
  message: 'Too many forum post attempts. Please try again later.'
});
app.use('/api/forum', forumCreateLimiter);

// Body parsing middleware
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Ensure all API responses are JSON
app.use('/api', apiJsonDefault);

// Compression middleware
app.use(compression());

// Cache-Control for API responses, applied at send time (via the res.json /
// res.send wrappers) so the header reflects the FINAL status. The previous
// version set `public, max-age=60` before routing, which labelled anonymous
// 401s from auth-required routes (/api/clubs, /api/agenda,
// /api/events/registrations/mine), 404s matched by bare string prefixes
// (/api/eventsXYZ) and any 500 from a listed route as publicly cacheable.
//
// Public caching is limited to exact GET paths whose anonymous response is
// identical for every anonymous caller:
//   - GET /api/events — optionalAuth; anonymous payloads strip organiser
//     ids, signed-in viewers additionally get their registration state and
//     are served `private, no-cache` below.
//   - GET /api/hostel/menu and /menu/week — no auth, depends only on ?date=.
// /api/clubs and /api/agenda are deliberately NOT in the set: both require
// authMiddleware, so "public" only ever labelled their 401s. The same goes
// for admin-gated lists such as /api/admin/departments. Every other API
// response defaults to `private, no-store` unless the handler set its own
// Cache-Control first (calendar feed, bulk export keep theirs). Responses
// sent via res.sendFile/res.download bypass these wrappers and keep the
// header their handler set (the download routes set `private, no-store`).
const PUBLIC_API_GET_PATHS = new Set(['/api/events', '/api/hostel/menu', '/api/hostel/menu/week']);

app.use('/api/', (req, res, next) => {
  const rawPath = (req.originalUrl || '').split('?')[0];
  const pathOnly = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath;
  const isPublicCandidate = (req.method === 'GET' || req.method === 'HEAD') && PUBLIC_API_GET_PATHS.has(pathOnly);
  const hasAuthorization = Boolean(req.headers.authorization);

  function applyApiCacheHeader() {
    if (res.headersSent || res.getHeader('Cache-Control')) return;
    if (isPublicCandidate && res.statusCode === 200) {
      if (hasAuthorization) {
        // Personalised response (e.g. events "am I registered"): a shared
        // cache must not hand one user's copy to another.
        res.set('Cache-Control', 'private, no-cache');
      } else {
        res.set('Cache-Control', 'public, max-age=60');
      }
      res.vary('Authorization');
    } else {
      res.set('Cache-Control', 'private, no-store');
    }
  }

  const originalJson = res.json.bind(res);
  res.json = function apiJson(...args) {
    applyApiCacheHeader();
    return originalJson(...args);
  };
  const originalSend = res.send.bind(res);
  res.send = function apiSend(...args) {
    applyApiCacheHeader();
    return originalSend(...args);
  };
  next();
});

// Logging middleware. URLs are logged through redactUrl so credentials in query
// strings (calendar subscription tokens) never reach the access log.
morgan.token('safe-url', (req) => redactUrl(req.originalUrl || req.url));
morgan.token('request-id', (req) => req.id || '-');
if (process.env.NODE_ENV === 'development') {
  app.use(morgan(':method :safe-url :status :response-time ms - :res[content-length] :request-id'));
} else {
  app.use(morgan(':remote-addr - :remote-user [:date[clf]] ":method :safe-url HTTP/:http-version" :status :res[content-length] ":referrer" ":user-agent" :request-id'));
}

// URL Obfuscation Middleware - Must come BEFORE static file serving
// Redirects direct HTML page access to obfuscated URLs
app.use((req, res, next) => {
  const reqPath = req.path;
  
  // Skip if not an HTML page request or if it's an API/static/web route
  if (!urlRouter.shouldObfuscatePath(reqPath)) {
    return next();
  }
  
  // Check if it's a direct HTML file access that should be obfuscated
  const pageKey = urlRouter.getPageKeyFromPath(reqPath);
  if (pageKey) {
    const obfuscatedUrl = urlRouter.getObfuscatedUrl(pageKey);
    return res.redirect(obfuscatedUrl);
  }
  
  // Check for common page paths (without .html extension)
  const commonPaths = {
    '/login': 'login',
    '/register': 'register',
    '/creator': 'creator'
  };
  
  if (commonPaths[reqPath]) {
    const obfuscatedUrl = urlRouter.getObfuscatedUrl(commonPaths[reqPath]);
    return res.redirect(obfuscatedUrl);
  }
  
  next();
});

// Serve static files (uploads)
// On Vercel, runtime uploads land in /tmp; fall through to the bundled
// repo uploads directory (demo/seed files) for anything not found there.
const { getUploadsBaseDir } = require('./utils/uploads-dir.util');
// Security: only the avatars subdir is public (profile pictures shown to
// logged-in users). admitcards/ contain PII and notes/ are gated content, so
// they are NOT served statically anymore — clients must use the auth-checked
// download routes (/api/admitcard/:studentId/download, /api/notes/:id/download).
const uploadsBaseDir = getUploadsBaseDir();
// '/uploads/avatars' is the legacy public path older profile records still store,
// so it stays as an alias of the canonical '/static/uploads/avatars'.
// Uploaded avatars are stored under crypto.randomUUID() filenames
// (server/config/multer.js) and a replacement photo deletes the old file and
// points the profile at the new URL (profile.controller.js), so the content
// at an avatar URL never changes — cache them like fingerprinted assets
// instead of express.static's default `public, max-age=0`, which forced a
// revalidation round-trip for every avatar on every page.
const avatarStaticOptions = {
  setHeaders(res) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  }
};
['/static/uploads/avatars', '/uploads/avatars'].forEach((mountPath) => {
  app.use(mountPath, express.static(path.join(uploadsBaseDir, 'avatars'), avatarStaticOptions));
  if (IS_SERVERLESS) {
    app.use(mountPath, express.static(path.join(__dirname, '../uploads/avatars'), avatarStaticOptions));
  }
});

// Serve client static assets (CSS, JS, images) - needed for pages served from /web/:sessionId
// Generous rate limiter for static CSS/JS/assets to prevent 429 burst failures across shared campus NATs
const assetsLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 3000,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many requests, please try again later.'
});

function setStaticAssetCacheHeaders(res) {
  res.setHeader('Cache-Control', 'public, max-age=3600');
}

// Dev design-review screenshots under client/.hallmark must never be served
// (also excluded from Docker/Vercel artifacts via .dockerignore/.vercelignore).
app.use('/.hallmark', (req, res) => res.status(404).end());

app.use('/css', assetsLimiter, express.static(path.join(__dirname, '../client/css'), {
  setHeaders: setStaticAssetCacheHeaders
}));
app.use('/js', assetsLimiter, express.static(path.join(__dirname, '../client/js'), {
  setHeaders: setStaticAssetCacheHeaders
}));
app.use('/assets', assetsLimiter, express.static(path.join(__dirname, '../client/assets'), {
  setHeaders: setStaticAssetCacheHeaders
}));

// Rate limiter for static file routes
const staticFileLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  // Page views carry no session header, so this is per IP; many students share one
  // campus address, so the budget has to cover ordinary browsing.
  max: 3000,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many requests, please try again later.'
});

// Serve manifest and service worker with rate limiting
app.get('/manifest.json', staticFileLimiter, (req, res) => {
  res.sendFile(path.join(__dirname, '../client/manifest.json'));
});
app.get('/service-worker.js', staticFileLimiter, (req, res) => {
  // Explicit `no-cache` (store but revalidate before use, so the ETag 304
  // path stays cheap) instead of sendFile's default `public, max-age=0`:
  // the service worker script itself must never be served stale by a
  // browser or intermediary HTTP cache, or clients would run an old
  // worker (and its stale precache) indefinitely.
  res.sendFile(path.join(__dirname, '../client/service-worker.js'), {
    cacheControl: false,
    headers: { 'Cache-Control': 'no-cache' }
  });
});

// Serve releases (APK)
app.use('/releases', express.static(path.join(__dirname, '../releases')));

// Health check endpoint
app.get('/health', (req, res) => {
  setNoStore(res);
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    environment: process.env.NODE_ENV
  });
});

// API Routes
// Note: SOA routes are mounted first to avoid being caught by profile routes auth middleware
app.use('/api/soa', soaRoutes);
app.use('/api/auth', authRoutes);
app.use('/api', profileRoutes); // Profile routes (includes /api/users/me and /api/profile/*)
app.use('/api/admitcard', admitCardRoutes);
app.use('/api/users', userRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/marks', marksRoutes);
app.use('/api/files', fileRoutes);
app.use('/api/events', eventRoutes);
app.use('/api/assignments', assignmentRoutes);
app.use('/api/timetable', timetableRoutes);
app.use('/api/hostel', hostelRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/teacher', teacherRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/health', healthRoutes);
app.use('/api/bulk', bulkRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/question-bank', questionBankRoutes);
app.use('/api/rubrics', rubricRoutes);
app.use('/api/notes', notesRoutes);
app.use('/api/forum', forumRoutes);
app.use('/api/pyq', pyqRoutes);
app.use('/api/portal', portalRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/mobile', mobileRoutes);
app.use('/api/clubs', clubsRoutes);
app.use('/api/agenda', agendaRoutes);
app.use('/api/calendar.ics', calendarRoutes);
// REST chat endpoints (used as polling fallback where Socket.IO is unavailable, e.g. Vercel)
app.use('/api/chat', chatRoutes);

// Web routes for obfuscated URLs (/web/:sessionId)
app.use('/web', webRoutes);

// Link encoding redirect handler (/r/:encoded)
app.use('/r', redirectRoutes);

// Public pages now use direct routes for reliable navigation.
app.get('/', staticFileLimiter, (req, res) => {
  sendHtmlNoStore(res, path.join(__dirname, '../client/index.html'));
});

app.get('/index.html', staticFileLimiter, (req, res) => {
  const target = req.originalUrl.includes('?')
    ? `/${req.originalUrl.slice(req.originalUrl.indexOf('?'))}`
    : '/';
  res.redirect(target);
});

app.get('/home', (req, res) => {
  res.redirect('/');
});

app.get('/login', staticFileLimiter, (req, res) => {
  if (maybeRedirectToEncodedRoute(req, res, '/login')) return;
  sendHtmlNoStore(res, path.join(__dirname, '../client/login.html'));
});

app.get('/register', staticFileLimiter, (req, res) => {
  if (maybeRedirectToEncodedRoute(req, res, '/register')) return;
  sendHtmlNoStore(res, path.join(__dirname, '../client/register.html'));
});

app.get('/creator', staticFileLimiter, (req, res) => {
  if (maybeRedirectToEncodedRoute(req, res, '/creator')) return;
  sendHtmlNoStore(res, path.join(__dirname, '../client/creator.html'));
});

app.get('/login.html', staticFileLimiter, (req, res) => {
  if (maybeRedirectToEncodedRoute(req, res, '/login')) return;
  res.redirect('/login');
});

app.get('/register.html', staticFileLimiter, (req, res) => {
  if (maybeRedirectToEncodedRoute(req, res, '/register')) return;
  res.redirect('/register');
});

app.get('/creator.html', staticFileLimiter, (req, res) => {
  if (maybeRedirectToEncodedRoute(req, res, '/creator')) return;
  res.redirect('/creator');
});

// Serve connect-portal page directly (no obfuscation for OAuth redirect)
app.get('/connect-portal', staticFileLimiter, (req, res) => {
  if (maybeRedirectToEncodedRoute(req, res, '/connect-portal')) return;
  sendHtmlNoStore(res, path.join(__dirname, '../client/connect-portal.html'));
});

app.get('/connect-portal.html', staticFileLimiter, (req, res) => {
  if (maybeRedirectToEncodedRoute(req, res, '/connect-portal')) return;
  res.redirect('/connect-portal');
});

// Serve SOA portal scraper page directly
app.get('/soa-scraper', staticFileLimiter, (req, res) => {
  if (maybeRedirectToEncodedRoute(req, res, '/soa-scraper')) return;
  sendHtmlNoStore(res, path.join(__dirname, '../client/soa-scraper.html'));
});

app.get('/soa-scraper.html', staticFileLimiter, (req, res) => {
  if (maybeRedirectToEncodedRoute(req, res, '/soa-scraper')) return;
  res.redirect('/soa-scraper');
});

// Public anchor convenience routes
app.get('/about', (req, res) => {
  res.redirect('/index.html#about');
});

app.get('/features', (req, res) => {
  res.redirect('/index.html#features');
});

app.get('/academics', (req, res) => {
  res.redirect('/index.html#academics');
});

app.get('/contact', (req, res) => {
  res.redirect('/index.html#contact');
});

// Serve dashboard pages directly (needed for login redirects)
const dashboardPageExistsCache = new Map();

app.get('/dashboard/:page', staticFileLimiter, (req, res) => {
  const page = req.params.page;
  const canonicalPage = page.endsWith('.html') ? page.slice(0, -5) : page;
  const requestedPage = `${canonicalPage}.html`;
  
  // Validate page parameter to prevent path traversal attacks
  // Only allow alphanumeric characters, hyphens, and an optional .html extension
  if (!/^[a-zA-Z0-9-]+(?:\.html)?$/.test(page) || !/^[a-zA-Z0-9-]+$/.test(canonicalPage)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid page name'
    });
  }
  
  const dashboardDir = path.resolve(__dirname, '../client/dashboard');
  const filePath = path.join(dashboardDir, requestedPage);
  
  // Ensure the resolved path is within the dashboard directory
  const resolvedPath = path.resolve(filePath);
  if (!resolvedPath.startsWith(dashboardDir)) {
    return res.status(403).json({
      success: false,
      message: 'Access denied'
    });
  }

  let pageExists = dashboardPageExistsCache.get(resolvedPath);
  if (pageExists === undefined) {
    pageExists = fs.existsSync(resolvedPath);
    dashboardPageExistsCache.set(resolvedPath, pageExists);
  }

  if (!pageExists) {
    return res.status(404).json({
      success: false,
      message: 'Dashboard page not found'
    });
  }

  if (maybeRedirectToEncodedRoute(req, res, `/dashboard/${canonicalPage}`)) {
    return;
  }

  if (page.endsWith('.html')) {
    const queryIndex = req.originalUrl.indexOf('?');
    const query = queryIndex >= 0 ? req.originalUrl.slice(queryIndex) : '';
    return res.redirect(`/dashboard/${canonicalPage}${query}`);
  }
  
  sendHtmlNoStore(res, resolvedPath, (err) => {
    if (err && !res.headersSent) {
      res.status(404).json({
        success: false,
        message: 'Dashboard page not found'
      });
    }
  });
});

// 404 handler for API routes only
app.use('/api/*', (req, res) => {
  res.status(404).json({
    success: false,
    message: 'Route not found'
  });
});

// Error handling middleware (must be last)
app.use(errorHandler);

// Catch-all error handler to ensure JSON responses
app.use((err, req, res, next) => {
  if (!res.headersSent) {
    res.setHeader('Content-Type', 'application/json');
    const status = err.statusCode || 500;
    const isProd = process.env.NODE_ENV === 'production';
    if (!isProd) {
      console.error(err);
    }
    // Hide internal error details from clients in production (5xx only; 4xx messages stay client-facing)
    const message = isProd && status >= 500
      ? 'Internal Server Error'
      : err.message || 'Internal Server Error';
    res.status(status).json({
      success: false,
      message,
      requestId: req.id
    });
    return;
  }

  // Headers already went out (e.g. an error while streaming a PDF/download):
  // neither handler can send a JSON error now, and doing nothing would leave the
  // client hanging on a half-written response. Terminate it.
  if (!res.writableEnded) {
    res.end();
  }
});

// Initialize Redis cache
const { initRedis, closeRedis, isRedisConnected } = require('./config/redis.config');
const { startRenderKeepAlive } = require('./utils/render-keepalive');

// Start server (skipped on Vercel - the platform manages the HTTP listener)
const PORT = process.env.PORT || 5000;
let stopRenderKeepAlive = () => {};
let stopReminders = () => {};

if (!IS_SERVERLESS) {
  async function startServer() {
    try {
      // Initialize Redis connection (only in production)
      await initRedis();

      server.listen(PORT, '0.0.0.0', () => {
        const cacheType = isRedisConnected() ? 'Redis' : 'In-Memory';
        console.log(`
╔═══════════════════════════════════════════════════════╗
║   ITERasn hub                                       ║
║   Server running on port ${PORT}                        ║
║   Environment: ${process.env.NODE_ENV || 'development'}                      ║
║   Socket.IO: Enabled                                  ║
║   Cache: ${cacheType}                                        ║
╚═══════════════════════════════════════════════════════╝
      `);

        stopRenderKeepAlive = startRenderKeepAlive();
        stopReminders = startReminderScheduler();
      });
    } catch (error) {
      console.error('Failed to start server:', error);
      process.exit(1);
    }
  }

  // Start the server
  startServer();

  // Graceful shutdown: stop taking connections, let in-flight requests finish,
  // and force the exit after a grace period so a stuck keep-alive socket can
  // never leave the process (and the deploy) hanging.
  let shuttingDown = false;
  const SHUTDOWN_GRACE_MS = parseInt(process.env.SHUTDOWN_GRACE_MS, 10) || 10000;

  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, closing server gracefully...`);

    const forceExit = setTimeout(() => {
      console.error(`Shutdown did not finish within ${SHUTDOWN_GRACE_MS}ms; forcing exit`);
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    forceExit.unref();

    try {
      stopRenderKeepAlive();
      stopReminders();
      io.close();
      await new Promise((resolve) => server.close(resolve));
      await closeRedis();
      try {
        const { closePool } = require('./database/db-hybrid');
        if (typeof closePool === 'function') await closePool();
      } catch (poolError) {
        console.warn('Database pool close failed:', poolError.message);
      }
      console.log('Server closed');
      process.exit(0);
    } catch (error) {
      console.error('Error during shutdown:', error);
      process.exit(1);
    }
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // A rejected promise nobody handled is a bug to log, not a reason to drop
  // every connected user. An uncaught exception leaves the process in an
  // unknown state, so log it and exit for the supervisor to restart.
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection:', reason);
  });
  process.on('uncaughtException', (error) => {
    console.error('Uncaught exception:', error);
    shutdown('uncaughtException');
  });
}

module.exports = { app, server, io };
