const express = require('express');
const rateLimit = require('express-rate-limit');
const { authMiddleware, optionalAuth } = require('../middleware/auth');
const { isPortalEnabled, PORTAL_DISABLED_MESSAGE } = require('../config/featureFlags');
const cacheService = require('../services/cache.service');
const { getRecord } = require('../services/firebase-data.service');
const soaScraperService = require('../services/soa-scraper.service');
const {
  normalizeSoaPortalData,
  getPortalSnapshotForUser,
  persistPortalDataForUser,
  disconnectPortalForUser,
  serializeDate
} = require('../services/soa-data.service');

const { rateLimitKey } = require('../middleware/request-context');

const asyncHandler = require('../utils/async-handler');

const router = express.Router();
const OFFICIAL_PORTAL_URL = 'https://soaportals.com/StudentPortalSOA/';

// Keyed per signed-in user (see rateLimitKey) so a shared campus NAT does not
// exhaust a single common budget.
const captchaLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 12,
  keyGenerator: rateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    status: 'RATE_LIMITED',
    message: 'Too many CAPTCHA requests. Please wait a few minutes before trying again.'
  }
});

const importLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  keyGenerator: rateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    status: 'RATE_LIMITED',
    message: 'Too many SOA import attempts. Please wait before trying again.'
  }
});

function requireStudent(req, res, next) {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      status: 'AUTH_REQUIRED',
      message: 'Please log in to connect your SOA portal.'
    });
  }

  if (req.user.role !== 'student') {
    return res.status(403).json({
      success: false,
      status: 'ACCESS_DENIED',
      message: 'Only student accounts can connect an SOA portal.'
    });
  }

  return next();
}

function buildUnavailableResponse(snapshot = null, extra = {}) {
  return {
    success: false,
    status: 'PORTAL_DISABLED',
    message: PORTAL_DISABLED_MESSAGE,
    portalEnabled: false,
    demoAvailable: true,
    officialPortalUrl: OFFICIAL_PORTAL_URL,
    connection: snapshot?.status || {
      connected: false,
      isVerified: false,
      portalProvider: null,
      lastSynced: null,
      hasImportedData: false,
      needsReconnect: false,
      dataSource: null,
      profileSummary: null
    },
    ...extra
  };
}

function buildRuntimeUnavailableResponse(snapshot = null, runtime = null, extra = {}) {
  return {
    success: false,
    status: soaScraperService.STATUS_RUNTIME_UNAVAILABLE,
    message: runtime?.message || 'SOA import is temporarily unavailable on this server.',
    portalEnabled: false,
    demoAvailable: true,
    officialPortalUrl: OFFICIAL_PORTAL_URL,
    runtime,
    connection: snapshot?.status || {
      connected: false,
      isVerified: false,
      portalProvider: null,
      lastSynced: null,
      hasImportedData: false,
      needsReconnect: false,
      dataSource: null,
      profileSummary: null
    },
    ...extra
  };
}

async function invalidateStudentPortalCaches(userId) {
  if (!userId) return;
  await Promise.allSettled([
    cacheService.invalidateAttendance(userId),
    cacheService.invalidateMarks(userId),
    cacheService.invalidateUserData(userId)
  ]);
}

// Portal snapshot ownership gate, mirroring ai.routes.js (audit F5) and the
// marks/attendance equivalents. Only server-written portal fields on the
// owner's own users doc may act as a registration-number lookup key: token
// claims and the top-level registration_number field are client-claimed at
// open registration (doc id == claim), so keying by req.user.registration_number
// would hand a snapshot stored under a victim's registration number to anyone
// who registered claiming that number. The service's SQL tier also matches
// `user_id = $1 OR registration_number = $1`, so even a uid-only lookup whose
// uid IS a claimed registration number can return another user's row — hence
// the post-validation below.
function asRegNumberString(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function portalRegistrationNumberOf(userData) {
  if (!userData || typeof userData !== 'object') return undefined;
  return asRegNumberString(userData.portalRegistrationNumber)
    || asRegNumberString(userData.profile && (userData.profile.registrationNumber || userData.profile.registration_number))
    || asRegNumberString(userData.portalData && userData.portalData.profile && userData.portalData.profile.registrationNumber)
    || undefined;
}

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

// Shape of a missing snapshot (soa-data.service getPortalSnapshotForUser on an
// empty record). Callers in this file dereference snapshot.status /
// snapshot.normalizedData unconditionally, so a rejected snapshot must degrade
// to this empty shape rather than null.
function emptyPortalSnapshot(ownerId) {
  return {
    userId: ownerId || null,
    source: 'none',
    rawUserData: {},
    normalizedData: null,
    status: {
      connected: false,
      isVerified: false,
      portalProvider: null,
      lastSynced: null,
      hasImportedData: false,
      needsReconnect: false,
      dataSource: null,
      profileSummary: null
    }
  };
}

function isOwnedPortalSnapshot(snapshot, ownerId, acceptedRegNumbers = []) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const resolvedOwnerId = ownerId === undefined || ownerId === null ? '' : String(ownerId);
  const isOwnSnapshotDoc = Boolean(
    resolvedOwnerId && snapshot.source === 'firestore' && String(snapshot.userId || '') === resolvedOwnerId
  );
  if (isOwnSnapshotDoc) return true;
  if (!acceptedRegNumbers.length) return false;
  const regs = snapshotRegNumbersOf(snapshot);
  return acceptedRegNumbers.some((reg) => regs.includes(reg));
}

/**
 * Gated portal snapshot for the session owner (ownerId is always the
 * authenticated req.user.id in this file — every route here is a self read).
 * Keyed by the verified owner doc id plus ONLY the owner's server-written
 * portal marker (freshly re-read, never req.user portal claims).
 * `sessionProvenRegNumbers` is for the two in-request import callsites only:
 * a registration number proven by a successful loginAndScrape in a session
 * bound to this user, moments earlier in the same request. It is never
 * accepted on steady-state reads (/me, /status, captcha status).
 */
async function getOwnedPortalSnapshot({ ownerId, ownerDoc, sessionProvenRegNumbers = [] } = {}) {
  const resolvedOwnerId = ownerId === undefined || ownerId === null ? '' : String(ownerId);
  if (!resolvedOwnerId) return emptyPortalSnapshot('');
  const resolvedOwnerDoc = ownerDoc
    || await getRecord('users', resolvedOwnerId).catch(() => null);
  const verifiedPortalRegNumber = portalRegistrationNumberOf(resolvedOwnerDoc);
  const acceptedRegNumbers = [...new Set(
    [verifiedPortalRegNumber, ...sessionProvenRegNumbers].map(asRegNumberString).filter(Boolean)
  )];
  const snapshot = await getPortalSnapshotForUser({
    userId: resolvedOwnerId,
    registrationNumber: acceptedRegNumbers[0] || undefined
  }).catch(() => null);
  return isOwnedPortalSnapshot(snapshot, resolvedOwnerId, acceptedRegNumbers)
    ? snapshot
    : emptyPortalSnapshot(resolvedOwnerId);
}

async function loadSnapshot(req, options = {}) {
  return getOwnedPortalSnapshot({ ownerId: req.user?.id, ...options });
}

// Response shaping for the snapshot payloads below (GET /me, POST /login and
// /resync, POST /disconnect). Drops only fields no client of these endpoints
// reads:
// - `results`: normalizeSoaPortalData sets it to the very same array as
//   `marks.records`, so the wire copy is a byte-for-byte duplicate. Every web
//   consumer (personal-info, dashboard, timetable, admit-card, connect-portal
//   local cache) reads `marks.records`; Android never calls /soa/* (it uses
//   /portal/* + /mobile/snapshot, shaped by portal.controller/mobile-parity).
// - `raw.rawHtml` / `raw.tables` / `raw.profile`: top-level raw blobs present
//   only on the legacy-normalize path (stored snapshots already drop them via
//   compactPortalDataForStorage). Clients read only `raw.sections.*`.
// Response-only: returns a shallow copy and never mutates the snapshot, so
// other routes' internal reads of normalizedData are unaffected.
function shapePortalDataForResponse(data) {
  if (!data || typeof data !== 'object') return data;
  const { results, raw, ...rest } = data;
  const shaped = { ...rest };
  if (raw && typeof raw === 'object') {
    shaped.raw = {
      sections: raw.sections && typeof raw.sections === 'object' ? raw.sections : {}
    };
  } else if (raw !== undefined) {
    shaped.raw = raw;
  }
  return shaped;
}

router.get('/status', optionalAuth, async (req, res) => {
  try {
    const featureEnabled = isPortalEnabled();
    const snapshot = req.user ? await loadSnapshot(req) : null;
    const runtime = featureEnabled ? await soaScraperService.getRuntimeDiagnostics().catch(() => null) : null;
    const portalEnabled = featureEnabled && runtime?.ready !== false && runtime?.hasCapacity !== false;
    const message = !featureEnabled
      ? PORTAL_DISABLED_MESSAGE
      : runtime?.ready === false
        ? runtime.message
        : runtime?.hasCapacity === false
          ? runtime.message
        : 'SOA portal import is available.';

    return res.json({
      success: true,
      portalEnabled,
      demoAvailable: true,
      officialPortalUrl: OFFICIAL_PORTAL_URL,
      message,
      // Browser paths / session counts are server internals: signed-in callers only.
      runtime: req.user || !runtime
        ? runtime
        : { ready: runtime.ready, hasCapacity: runtime.hasCapacity, message: runtime.message },
      connection: snapshot?.status || {
        connected: false,
        isVerified: false,
        portalProvider: null,
        lastSynced: null,
        hasImportedData: false,
        needsReconnect: false,
        dataSource: null,
        profileSummary: null
      }
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      status: 'SCRAPE_ERROR',
      message: 'Failed to load SOA portal status.'
    });
  }
});

router.get('/me', authMiddleware, requireStudent, async (req, res) => {
  try {
    const snapshot = await loadSnapshot(req);

    return res.json({
      success: true,
      portalEnabled: isPortalEnabled(),
      demoAvailable: true,
      officialPortalUrl: OFFICIAL_PORTAL_URL,
      connection: snapshot.status,
      data: shapePortalDataForResponse(snapshot.normalizedData)
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      status: 'SCRAPE_ERROR',
      message: 'Failed to load imported SOA data.'
    });
  }
});

router.get('/captcha', authMiddleware, requireStudent, captchaLimiter, asyncHandler(async (req, res) => {
  if (!isPortalEnabled()) {
    try {
      const snapshot = await loadSnapshot(req);
      return res.status(503).json(buildUnavailableResponse(snapshot));
    } catch (snapshotError) {
      console.error('SOA unavailable-snapshot error:', snapshotError.message);
      return res.status(503).json({
        success: false,
        status: soaScraperService.STATUS_RUNTIME_UNAVAILABLE,
        message: 'The SOA portal import is currently unavailable.',
        portalEnabled: false,
        demoAvailable: true
      });
    }
  }

  try {
    const snapshot = await loadSnapshot(req);
    const runtime = await soaScraperService.getRuntimeDiagnostics();
    if (!runtime.ready || runtime.hasCapacity === false) {
      return res.status(503).json({
        success: false,
        status: runtime.ready ? soaScraperService.STATUS_SCRAPER_BUSY : soaScraperService.STATUS_RUNTIME_UNAVAILABLE,
        message: runtime.message,
        portalEnabled: false,
        demoAvailable: true,
        officialPortalUrl: OFFICIAL_PORTAL_URL,
        runtime,
        connection: snapshot?.status || {
          connected: false,
          isVerified: false,
          portalProvider: null,
          lastSynced: null,
          hasImportedData: false,
          needsReconnect: false,
          dataSource: null,
          profileSummary: null
        }
      });
    }

    const result = await soaScraperService.createSessionAndGetCaptcha({ userId: req.user.id });

    if (!result.success) {
      return res.status(
        result.status === 'PORTAL_UNREACHABLE' || result.status === soaScraperService.STATUS_RUNTIME_UNAVAILABLE
          || result.status === soaScraperService.STATUS_SCRAPER_BUSY
          ? 503
          : 500
      ).json({
        ...result,
        portalEnabled: result.status !== soaScraperService.STATUS_RUNTIME_UNAVAILABLE
          && result.status !== soaScraperService.STATUS_SCRAPER_BUSY,
        demoAvailable: true,
        officialPortalUrl: OFFICIAL_PORTAL_URL,
        runtime: result.runtime || runtime,
        connection: snapshot?.status || {
          connected: false,
          isVerified: false,
          portalProvider: null,
          lastSynced: null,
          hasImportedData: false,
          needsReconnect: false,
          dataSource: null,
          profileSummary: null
        }
      });
    }

    return res.json({
      success: true,
      status: result.status,
      sessionId: result.sessionId,
      captchaImage: result.captchaImage,
      message: result.message,
      officialPortalUrl: OFFICIAL_PORTAL_URL
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      status: 'SCRAPE_ERROR',
      message: 'Failed to fetch SOA CAPTCHA.',
      officialPortalUrl: OFFICIAL_PORTAL_URL
    });
  }
}));

router.post('/refresh-captcha', authMiddleware, requireStudent, captchaLimiter, asyncHandler(async (req, res) => {
  if (!isPortalEnabled()) {
    try {
      const snapshot = await loadSnapshot(req);
      return res.status(503).json(buildUnavailableResponse(snapshot));
    } catch (snapshotError) {
      console.error('SOA unavailable-snapshot error:', snapshotError.message);
      return res.status(503).json({
        success: false,
        status: soaScraperService.STATUS_RUNTIME_UNAVAILABLE,
        message: 'The SOA portal import is currently unavailable.',
        portalEnabled: false,
        demoAvailable: true
      });
    }
  }

  try {
    const { sessionId } = req.body || {};

    if (!sessionId) {
      return res.status(400).json({
        success: false,
        status: 'INVALID_REQUEST',
        message: 'Session ID is required.'
      });
    }

    const result = await soaScraperService.refreshCaptcha(sessionId, { userId: req.user.id });

    if (!result.success) {
      return res.status(
        result.status === 'SESSION_EXPIRED'
          ? 410
          : result.status === soaScraperService.STATUS_RUNTIME_UNAVAILABLE
            ? 503
            : 500
      ).json(result);
    }

    return res.json(result);
  } catch (error) {
    return res.status(500).json({
      success: false,
      status: 'SCRAPE_ERROR',
      message: 'Failed to refresh the SOA CAPTCHA.'
    });
  }
}));

async function handleImport(req, res) {
  if (!isPortalEnabled()) {
    const snapshot = await loadSnapshot(req);
    return res.status(503).json(buildUnavailableResponse(snapshot));
  }

  const { sessionId, regNo, password, captcha } = req.body || {};

  if (!sessionId || !regNo || !password || !captcha) {
    return res.status(400).json({
      success: false,
      status: 'INVALID_REQUEST',
      message: 'Session ID, registration number, password, and CAPTCHA are required.'
    });
  }

  try {
    const io = req.app.get('io');
    const progressRoom = req.user?.id ? `user:${req.user.id}` : null;
    const onProgress = ({ stage, detail } = {}) => {
      if (!io || !progressRoom || !stage) return;
      try {
        io.to(progressRoom).emit('soa-import-progress', {
          stage,
          detail: detail || null,
          at: Date.now()
        });
      } catch (_) {
        return;
      }
    };

    const result = await soaScraperService.loginAndScrape(sessionId, regNo, password, captcha, { onProgress, userId: req.user.id });
    req.body.password = null;

    if (!result.success) {
      const snapshot = await loadSnapshot(req);
      // 422, not 401: a wrong portal password/CAPTCHA is not an expired app session,
      // and the client logs the user out of the whole app on any 401.
      const statusCode = result.status === 'AUTH_FAILED'
        ? 422
        : result.status === 'SESSION_EXPIRED'
          ? 410
          : result.status === 'PORTAL_UNREACHABLE'
            ? 503
            : result.status === soaScraperService.STATUS_RUNTIME_UNAVAILABLE
              ? 503
              : result.status === 'BLOCKED_BY_SITE'
                ? 503
                : 500;

      return res.status(statusCode).json({
        ...result,
        officialPortalUrl: OFFICIAL_PORTAL_URL,
        connection: snapshot.status
      });
    }

    const normalizedData = result.data?.provider === 'soa'
      ? result.data
      : normalizeSoaPortalData(result.data);

    try {
      await persistPortalDataForUser({
        userId: req.user.id,
        registrationNumber: regNo,
        normalizedData,
        isVerified: true,
        portalConnected: true
      });
    } catch (error) {
      if (error?.code === 'PORTAL_PERSIST_FAILED') {
        // Persist just failed, so on a first import the server-written marker
        // is not on the owner doc yet and the strict gate would reject the
        // SQL/memory copy this persist attempt just wrote under
        // [userId, regNo] — exactly the copy this fallback exists to salvage.
        // regNo was proven moments ago by the successful session-bound
        // loginAndScrape above (portal password + CAPTCHA, session owner ==
        // req.user.id), so it may act as a session-proven marker for THIS
        // request only; post-validation still requires the returned
        // snapshot's registration numbers to include it (or the verified
        // marker / an own-doc Firestore hit).
        const fallbackSnapshot = await getOwnedPortalSnapshot({
          ownerId: req.user.id,
          sessionProvenRegNumbers: [normalizedData?.profile?.registrationNumber, regNo]
        });

        if (fallbackSnapshot.status?.hasImportedData && fallbackSnapshot.normalizedData) {
          await invalidateStudentPortalCaches(req.user.id);
          onProgress({ stage: 'done' });
          return res.json({
            success: true,
            status: 'SUCCESS_WITH_LOCAL_CACHE',
            message: 'SOA data imported successfully.',
            warning: 'SOA data could not be saved to durable storage on the server, but it is available in this session cache now.',
            officialPortalUrl: OFFICIAL_PORTAL_URL,
            redirectTo: '/dashboard/student-personal-info',
            connection: fallbackSnapshot.status,
            data: shapePortalDataForResponse(fallbackSnapshot.normalizedData)
          });
        }
      }

      throw error;
    }

    await invalidateStudentPortalCaches(req.user.id);

    // Same in-request session proof as the persist-failure fallback above:
    // when Firestore is not ready but the SQL/memory persist succeeded, no
    // server-written marker exists on the owner doc yet, so the strict gate
    // alone would reject the snapshot this very request just persisted.
    const snapshot = await loadSnapshot(req, {
      sessionProvenRegNumbers: [normalizedData?.profile?.registrationNumber, regNo]
    });

    if (!snapshot.status?.hasImportedData || !snapshot.normalizedData) {
      return res.status(502).json({
        success: false,
        status: 'PERSISTENCE_ERROR',
        message: 'SOA data was fetched, but it could not be saved to your account. Please try again.',
        officialPortalUrl: OFFICIAL_PORTAL_URL
      });
    }

    onProgress({ stage: 'done' });

    return res.json({
      success: true,
      status: 'SUCCESS',
      message: 'SOA data imported successfully.',
      officialPortalUrl: OFFICIAL_PORTAL_URL,
      redirectTo: '/dashboard/student-personal-info',
      connection: snapshot.status,
      data: shapePortalDataForResponse(snapshot.normalizedData)
    });
  } catch (error) {
    const isPersistenceError = error?.code === 'PORTAL_PERSIST_FAILED';
    if (isPersistenceError) {
      console.error(`[SOA Import] Failed to persist SOA data for ${req.user?.id || regNo}: ${error.message}`);
    }

    return res.status(isPersistenceError ? 502 : 500).json({
      success: false,
      status: isPersistenceError ? 'PERSISTENCE_ERROR' : 'SCRAPE_ERROR',
      message: isPersistenceError
        ? 'SOA data was fetched, but it could not be saved to your account. Please try again.'
        : 'SOA import failed. Please try again with a fresh CAPTCHA.'
    });
  }
}

router.post('/login', authMiddleware, requireStudent, importLimiter, asyncHandler(handleImport));
router.post('/resync', authMiddleware, requireStudent, importLimiter, asyncHandler(handleImport));

router.post('/disconnect', authMiddleware, requireStudent, async (req, res) => {
  try {
    // disconnectPortalForUser re-reads and returns a snapshot internally, so
    // it bypasses loadSnapshot: key it by the verified portal marker (never
    // the claimed req.user.registration_number) and post-validate its return.
    const ownerDoc = await getRecord('users', req.user.id).catch(() => null);
    const verifiedPortalRegNumber = portalRegistrationNumberOf(ownerDoc);
    const disconnected = await disconnectPortalForUser({
      userId: req.user.id,
      registrationNumber: verifiedPortalRegNumber
    });
    const snapshot = isOwnedPortalSnapshot(
      disconnected,
      req.user.id,
      verifiedPortalRegNumber ? [verifiedPortalRegNumber] : []
    ) ? disconnected : emptyPortalSnapshot(req.user.id);

    await invalidateStudentPortalCaches(req.user.id);

    return res.json({
      success: true,
      message: 'SOA portal disconnected. Cached imported data is still available in this app.',
      connection: snapshot.status,
      data: shapePortalDataForResponse(snapshot.normalizedData)
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to disconnect SOA portal.'
    });
  }
});

router.delete('/session/:sessionId', authMiddleware, async (req, res) => {
  try {
    const { sessionId } = req.params;

    if (!sessionId) {
      return res.status(400).json({
        success: false,
        status: 'INVALID_REQUEST',
        message: 'Session ID is required.'
      });
    }

    const result = await soaScraperService.closeSession(sessionId, { userId: req.user.id });

    if (result && result.closed === false && result.reason === 'not_owner') {
      return res.status(403).json({
        success: false,
        message: 'You do not own this session.'
      });
    }

    return res.json({
      success: true,
      message: 'SOA portal session closed successfully.',
      closedAt: serializeDate(new Date())
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to close SOA portal session.'
    });
  }
});

module.exports = router;
