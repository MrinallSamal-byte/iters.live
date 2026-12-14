const express = require('express');
const router = express.Router();
const { db, auth, isFirebaseAdminReady } = require('../database/firebase');
const { body, validationResult } = require('express-validator');
const { authMiddleware } = require('../middleware/auth');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const sessionModule = require('../middleware/session');
const { createAppSessionToken, verifyAppSessionToken, redactCredentials } = require('../utils/app-session');
const { setFirebaseAuthPassword, revokeFirebaseRefreshTokens } = require('../services/firebase-auth-sync.service');
const { getLocalDemoUser, getAllLocalUsers, registerLocalDemoStudent } = require('../services/demo-auth.service');
const { revokeUserSessions, invalidateLiveUser } = require('../services/session-guard.service');
const { isValidDocId } = require('../services/firebase-data.service');
const bcrypt = require('bcrypt');

// Demo accounts ship with publicly known passwords, so they are opt-in only and never
// in production. (Previously any host with NODE_ENV unset got them whenever Firebase failed to init.)
const allowLocalDemoAuth = process.env.ALLOW_LOCAL_DEMO_AUTH === 'true' && process.env.NODE_ENV !== 'production';

// Strict limiter for credential endpoints (brute-force protection)
// Only failed attempts count: many students share one campus IP, and a run of
// successful sign-ins must not lock the rest of them out.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many login attempts. Please try again later.' }
});

// Dedicated limiter for account creation (prevents mass registration abuse)
const registerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many registration attempts. Please try again later.' }
});

// Registration numbers double as Firestore document ids, so they must be a
// conservative, path-safe token (no slashes, spaces or control characters).
const REGISTRATION_NUMBER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,39}$/;

// Hash compared against when the account does not exist, so response time does
// not reveal whether a registration number is registered.
// The dummy hash must use the same cost as real hashes or the faster response
// would still reveal that an account does not exist.
const BCRYPT_COST = 12;
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('timing-equalisation-only', BCRYPT_COST);

function sendValidationErrors(req, res) {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  // express-validator echoes the submitted value in each error detail.
  // Never send a credential field back to the client, even the caller's own.
  const details = errors.array().map((error) => {
    if (error.path !== 'password') return error;
    const detail = { ...error };
    delete detail.value;
    return detail;
  });
  res.status(400).json({
    success: false,
    message: details[0].msg || 'Invalid request',
    errors: details
  });
  return true;
}

// Credential fields must never be echoed back inside a user object, whatever
// name a record stored them under (legacy rows use `password_hash`), and
// whatever object they are nested in: user records carry profile/portalData
// sub-objects that may hold credential-shaped keys of their own, so stripping
// is deep and case/separator-insensitive (see redactCredentials in
// utils/app-session.js, which also drops the internal sessions_revoked_at
// stamp). Every non-credential field is preserved — except `portalData`,
// which is dropped entirely: it is the fat normalized portal snapshot
// (marks, fees, raw sections; 63,778B seeded) and inflates every auth
// response. Clients fetch that data via /soa/me (web) or the mobile
// snapshot / /portal endpoints (Android), never from auth responses; the
// stored record is untouched.
function sanitizeUser(user) {
  if (!user || typeof user !== 'object') return user;
  const safeUser = redactCredentials(user);
  if (safeUser && safeUser !== user && typeof safeUser === 'object') {
    delete safeUser.portalData;
  }
  return safeUser;
}

function buildLocalDemoLoginResponse(user) {
  const localAccessToken = `demo-local-${user.registration_number || user.id || user.role}-${Date.now()}`;
  return {
    success: true,
    message: 'Demo login successful',
    data: {
      user: sanitizeUser(user),
      accessToken: localAccessToken,
      appAccessToken: createAppSessionToken(user, {
        demoMode: true,
        authMode: 'local-demo'
      }),
      refreshToken: null,
      demoMode: true,
      authMode: 'local-demo'
    }
  };
}

/**
 * POST /api/auth/google-login
 * Verify Google ID token and create/return session
 * 
 * Case A - Existing user with portal connected → Redirect to Dashboard
 * Case B - New user (never connected portal) → Redirect to /connect-portal
 */
router.post('/google-login', loginLimiter, async (req, res, next) => {
  try {
    if (!isFirebaseAdminReady) {
      return res.status(503).json({
        success: false,
        message: 'Google login is unavailable until Firebase Admin is configured.'
      });
    }

    const { idToken } = req.body;

    if (!idToken) {
      return res.status(400).json({ success: false, message: 'ID Token is required' });
    }

    // Verify the ID token. Only a failure here means "bad token"; any later
    // failure is a server problem and must not be reported as one.
    let decodedToken;
    try {
      decodedToken = await auth.verifyIdToken(idToken);
    } catch (tokenError) {
      console.error('Google Login token verification failed:', tokenError.message);
      return res.status(401).json({ success: false, message: 'Invalid ID Token' });
    }
    const { uid, email, name, picture } = decodedToken;

    // A verified token without a usable uid cannot be bound to (or create) an
    // account; reject it as a bad token instead of failing downstream on
    // uid.substring / doc(undefined).
    if (typeof uid !== 'string' || !uid) {
      return res.status(401).json({ success: false, message: 'Invalid ID Token' });
    }

    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'The Google account has no email address, so it cannot be used to sign in.'
      });
    }

    // Match on the exact address first, then the lower-cased one (registration
    // lower-cases emails; rows written by other paths may not be).
    let usersSnapshot = await db.collection('users').where('email', '==', email).limit(1).get();
    const lowerEmail = String(email).trim().toLowerCase();
    if (usersSnapshot.empty && lowerEmail !== email) {
      usersSnapshot = await db.collection('users').where('email', '==', lowerEmail).limit(1).get();
    }

    let existingDoc = usersSnapshot.empty ? null : usersSnapshot.docs[0];

    // The Firebase uid doubles as the document id for accounts created through
    // this app. Never create over a document that already exists: that would
    // reset the role, re-activate a deactivated user and wipe the credentials.
    if (!existingDoc && isValidDocId(uid)) {
      const uidDoc = await db.collection('users').doc(uid).get();
      if (uidDoc.exists) existingDoc = uidDoc;
    }

    let user;
    let userId;
    let isNewUser = false;
    let needsPortalConnection = false;

    if (!existingDoc) {
      // An unverified address proves nothing about ownership, so it cannot
      // create an account that later email-based linking would trust.
      if (decodedToken.email_verified !== true) {
        return res.status(401).json({
          success: false,
          message: 'The Google account email is not verified, so it cannot be used to sign in.'
        });
      }

      // New user - create account and go directly to dashboard
      // Portal fetching is suspended - users go straight to dashboard
      isNewUser = true;
      needsPortalConnection = false; // Disabled: Portal connection page is suspended

      userId = uid; // Use Firebase UID as ID
      const newUser = {
        name: name || 'Google User',
        email: lowerEmail,
        email_verified: true,
        role: 'student', // Default role
        profile_picture: picture || null,
        is_active: true,
        created_at: new Date(),
        last_login: new Date(),
        registration_number: 'GOOGLE_' + uid.substring(0, 8).toUpperCase(),
        // Portal connection fields - defaulting to connected with demo data
        portalConnected: true, // Mark as connected so user goes to dashboard
        isVerified: false,
        profile: null
      };

      try {
        await db.collection('users').doc(userId).create(newUser);
        user = newUser;
        user.id = userId;
      } catch (createError) {
        // Lost a race with a concurrent first sign-in: fall through as existing.
        if (!(createError?.code === 6 || /ALREADY_EXISTS/i.test(createError?.message || ''))) {
          throw createError;
        }
        isNewUser = false;
        existingDoc = await db.collection('users').doc(userId).get();
      }
    }

    if (existingDoc) {
      const userDoc = existingDoc;
      user = userDoc.data();
      user.id = userDoc.id;

      // Matching an existing account by email is only safe when Google has
      // verified that address; an unverified token cannot prove ownership.
      if (decodedToken.email_verified !== true) {
        return res.status(401).json({
          success: false,
          message: 'The Google account email is not verified, so it cannot be used to sign in.'
        });
      }

      if (user.is_active === false) {
        return res.status(403).json({ success: false, message: 'Account is inactive.' });
      }

      // A session issued before the user was signed out everywhere is dead.
      const revokedAt = Date.parse(user.sessions_revoked_at || '');
      const issuedAt = Number(decodedToken.auth_time || decodedToken.iat);
      if (!Number.isNaN(revokedAt) && Number.isFinite(issuedAt) && issuedAt * 1000 < revokedAt) {
        return res.status(401).json({
          success: false,
          message: 'Session has been revoked. Please sign in again.',
          code: 'SESSION_REVOKED'
        });
      }

      // Portal fetching is suspended - all users go directly to dashboard
      needsPortalConnection = false; // Always go to dashboard

      const update = { last_login: new Date() };

      // Open self-registration never verifies the email. If this account was
      // registered that way (email_verified === false), whoever registered it
      // knows its password and may hold live sessions, while Google has now
      // proven the real owner of the address. Hand the account to that owner:
      // drop the password and revoke every session issued before this sign-in.
      if (user.email_verified === false) {
        update.email_verified = true;
        update.password = null;
        update.password_hash = null;
        // Just before the current second, so the session issued below (whose
        // iat is this second) is not itself treated as revoked.
        update.sessions_revoked_at = new Date(Math.floor(Date.now() / 1000) * 1000 - 1).toISOString();
        user.email_verified = true;
        user.sessions_revoked_at = update.sessions_revoked_at;
      } else if (user.email_verified === undefined) {
        update.email_verified = true;
      }

      await userDoc.ref.update(update);
      if (update.sessions_revoked_at) {
        invalidateLiveUser(user.id);
        // Nulling the Firestore password (above) kills /login for whoever
        // pre-registered this address, but registration also created a
        // Firebase Auth user (uid = doc id) holding the same password. That
        // credential can still mint Firebase ID tokens, and a fresh sign-in
        // gets auth_time after sessions_revoked_at, so the revocation stamp
        // alone would not stop it. Rotate it to an unknown random password
        // and revoke its refresh tokens (best effort, like /password).
        // The helpers report failure by returning false rather than throwing
        // (and could throw in future), so treat both as failure here. Log a
        // sanitized warning per failed step so ops can detect a still-live
        // old credential and complete the rotation manually. Never log the
        // uid/email (identifiers), never let logging throw, and never let a
        // failed step stop the other step or change the handover outcome.
        let passwordRotationSucceeded = false;
        let refreshTokenRevocationSucceeded = false;
        let passwordRotationError;
        let refreshTokenRevocationError;
        try {
          passwordRotationSucceeded =
            (await setFirebaseAuthPassword(user.id, crypto.randomBytes(24).toString('hex'))) === true;
        } catch (error) {
          passwordRotationError = error;
        }
        try {
          refreshTokenRevocationSucceeded =
            (await revokeFirebaseRefreshTokens(user.id)) === true;
        } catch (error) {
          refreshTokenRevocationError = error;
        }
        const warnHandoverRotationFailure = (operation, error) => {
          try {
            console.warn({
              event: 'google-handover-rotation-failed',
              operation,
              passwordRotationSucceeded,
              refreshTokenRevocationSucceeded,
              errorName: String(
                (error && error.name) || 'BestEffortHelperReturnedFalse'
              ).slice(0, 120),
              errorMessage: String((error && error.message) || '').slice(0, 120)
            });
          } catch (_) {
            // Logging must never affect the handover outcome.
          }
        };
        if (!passwordRotationSucceeded) {
          warnHandoverRotationFailure('password-rotation', passwordRotationError);
        }
        if (!refreshTokenRevocationSucceeded) {
          warnHandoverRotationFailure('refresh-token-revocation', refreshTokenRevocationError);
        }
      }
    }

    res.json({
      success: true,
      message: 'Login successful',
      data: {
        user: sanitizeUser(user),
        token: idToken,
        appAccessToken: createAppSessionToken(user, {
          authMode: 'google-id-token'
        }),
        isNewUser,
        needsPortalConnection,
        redirectUrl: null // Portal connection page is suspended - go directly to dashboard
      }
    });

  } catch (error) {
    console.error('Google Login Error:', error);
    next(error);
  }
});

/**
 * POST /api/auth/login
 * Login with registration_number and password (Legacy/Dummy Accounts)
 * 
 * Case C - Direct login with reg+pass automatically triggers portal sync
 * User never sees /connect-portal unless using Google OAuth first time
 */
router.post('/login', loginLimiter, [
  body('registration_number').trim().notEmpty().withMessage('Registration number is required'),
  body('password').notEmpty().withMessage('Password is required')
], async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { registration_number, password } = req.body;

    if (typeof registration_number !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ success: false, message: 'Registration number and password must be text' });
    }

    if (!isFirebaseAdminReady) {
      if (allowLocalDemoAuth) {
        const demoUser = getLocalDemoUser(registration_number, password);
        if (!demoUser) {
          return res.status(401).json({ success: false, message: 'Invalid registration number or password' });
        }

        return res.json(buildLocalDemoLoginResponse(demoUser));
      }

      return res.status(503).json({
        success: false,
        message: 'Login is unavailable until Firebase Admin is configured on the server.'
      });
    }

    // Registration numbers are document ids: anything that cannot be one
    // cannot be a registered account (and must not reach the SDK, which throws).
    const userDoc = isValidDocId(registration_number)
      ? await db.collection('users').doc(registration_number).get()
      : null;

    // Google-created accounts have no password hash. Compare against a dummy
    // hash in every "no usable credentials" case so timing is uniform.
    // Records written by older builds may hold the hash under `password_hash`
    // (the password-change endpoint still accepts that field), so fall back
    // to it exactly as that endpoint does; the Google handover nulls both.
    const userRecord = userDoc?.exists ? userDoc.data() : null;
    const storedHash = userRecord && typeof userRecord.password === 'string' && userRecord.password
      ? userRecord.password
      : (userRecord && typeof userRecord.password_hash === 'string' && userRecord.password_hash
        ? userRecord.password_hash
        : null);
    const isPasswordValid = await bcrypt.compare(password, storedHash || DUMMY_PASSWORD_HASH);

    if (!userDoc?.exists || !storedHash || !isPasswordValid) {
      return res.status(401).json({ success: false, message: 'Invalid registration number or password' });
    }

    const user = userDoc.data();

    if (user.is_active === false) {
      return res.status(403).json({ success: false, message: 'Account is inactive.' });
    }

    // Update last login
    await userDoc.ref.update({ last_login: new Date() });

    // Credentials are stripped from the response object below via
    // sanitizeUser; the bcrypt comparison above already used the stored hash.
    user.id = userDoc.id;

    // Generate Firebase custom token
    const customToken = await auth.createCustomToken(user.id, { role: user.role });

    // SUSPENDED: Portal auto-sync is disabled
    // Users will go directly to dashboard after login
    // The portal fetching feature has been temporarily suspended
    let portalSyncResult = null;

    res.json({
      success: true,
      message: 'Login successful',
      data: {
        user: sanitizeUser(user),
        accessToken: customToken,
        appAccessToken: createAppSessionToken(user, {
          authMode: 'firebase-custom-token'
        }),
        refreshToken: null,
        portalSync: portalSyncResult
      }
    });

  } catch (error) {
    next(error);
  }
});

/**
 * Whether any account already uses this email. Registration is open, and Google
 * sign-in later links accounts by email, so an email must belong to one account.
 */
async function isEmailInUse(email) {
  const existing = await db.collection('users').where('email', '==', email).limit(1).get();
  return !existing.empty;
}

/**
 * Whether any account already carries this registration number as a stored
 * field. The document create() in the register handlers only refuses a
 * second account whose *document id* is the registration number (password
 * accounts). Google-created accounts are stored under their Firebase uid
 * and carry the registration number as a field instead, so create() alone
 * would let a password registration claim the same number a second time.
 */
async function isRegistrationNumberInUse(registrationNumber) {
  const existing = await db.collection('users').where('registration_number', '==', registrationNumber).limit(1).get();
  return !existing.empty;
}

/**
 * POST /api/auth/register-student
 * Register a new student
 */
router.post('/register-student', registerLimiter, [
  body('name').trim().notEmpty().withMessage('Name is required').isLength({ max: 120 }).withMessage('Name is too long'),
  body('registration_number').trim()
    .matches(REGISTRATION_NUMBER_PATTERN)
    .withMessage('Registration number must be 3-40 letters, digits, hyphens or underscores'),
  body('email').trim().isEmail().withMessage('A valid email address is required').normalizeEmail({ gmail_remove_dots: false }),
  body('password').isLength({ min: 6, max: 128 }).withMessage('Password must be 6-128 characters'),
  body('year').optional({ nullable: true, checkFalsy: true }).isInt({ min: 1, max: 6 }).withMessage('Year must be a number between 1 and 6'),
  body('department').optional({ nullable: true }).isString().trim().isLength({ max: 60 }),
  body('section').optional({ nullable: true }).isString().trim().isLength({ max: 10 })
], async (req, res, next) => {
  try {
    // The validators above only collect errors; they reject nothing until checked.
    if (sendValidationErrors(req, res)) return;

    if (!isFirebaseAdminReady) {
      if (!allowLocalDemoAuth) {
        return res.status(503).json({
          success: false,
          message: 'Student registration requires Firebase Admin configuration.'
        });
      }

      const { name, registration_number, email, password, department, year, section } = req.body;

      // Same 409 the Firebase branch returns for a taken registration number.
      if (getAllLocalUsers()[registration_number]) {
        return res.status(409).json({ success: false, message: 'User already exists' });
      }

      const user = registerLocalDemoStudent({
        name,
        registration_number,
        email,
        password,
        department,
        year,
        section
      });

      return res.status(201).json({
        success: true,
        message: 'Student registered successfully in local demo mode',
        data: {
          user: sanitizeUser(user),
          accessToken: `demo-local-${user.registration_number || user.id}-${Date.now()}`,
          appAccessToken: createAppSessionToken(user, {
            demoMode: true,
            authMode: 'local-demo'
          }),
          refreshToken: null,
          demoMode: true,
          authMode: 'local-demo'
        }
      });
    }

    const { name, registration_number, email, password, department, year, section } = req.body;

    if (await isEmailInUse(email)) {
      return res.status(409).json({ success: false, message: 'An account with this email already exists' });
    }

    if (await isRegistrationNumberInUse(registration_number)) {
      return res.status(409).json({ success: false, message: 'User already exists' });
    }

    const hashedPassword = await bcrypt.hash(password, BCRYPT_COST);

    const parsedYear = Number.parseInt(year, 10);
    const newUser = {
      name,
      registration_number,
      email,
      password: hashedPassword,
      department: department || null,
      year: Number.isFinite(parsedYear) ? parsedYear : null,
      section: section || null,
      role: 'student',
      is_active: true,
      // Open registration does not verify the address; Google sign-in later
      // hands the account to the verified owner (see /google-login).
      email_verified: false,
      created_at: new Date(),
      last_login: null
    };

    const userRef = db.collection('users').doc(registration_number);
    try {
      await userRef.create(newUser);
    } catch (createError) {
      if (createError?.code === 6 || /ALREADY_EXISTS/i.test(createError?.message || '')) {
        return res.status(409).json({ success: false, message: 'User already exists' });
      }
      throw createError;
    }

    // Create Firebase Auth user too?
    // Ideally yes, but for now we are just storing in Firestore to match existing logic.
    // If we want them to login via Firebase Auth, we should create an Auth user.
    try {
      await auth.createUser({
        uid: registration_number,
        email: email,
        password: password,
        displayName: name
      });
    } catch (e) {
      console.warn('Failed to create Firebase Auth user (might already exist):', e.message);
    }

    res.status(201).json({
      success: true,
      message: 'Student registered successfully',
      data: {
        user: {
          id: registration_number,
          name: newUser.name,
          registration_number: newUser.registration_number,
          email: newUser.email,
          department: newUser.department,
          year: newUser.year,
          section: newUser.section,
          role: newUser.role,
          is_active: newUser.is_active
        },
        appAccessToken: createAppSessionToken({
          id: registration_number,
          name: newUser.name,
          registration_number: newUser.registration_number,
          email: newUser.email,
          department: newUser.department,
          year: newUser.year,
          section: newUser.section,
          role: newUser.role,
          is_active: newUser.is_active
        }, {
          authMode: 'app-session'
        }),
        refreshToken: null
      }
    });

  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/auth/register-teacher
 * Request a teacher account. Teachers can write marks and attendance, so the
 * account is created inactive and an admin must activate it (admin users page);
 * no session is issued here.
 */
router.post('/register-teacher', registerLimiter, [
  body('name').trim().notEmpty().withMessage('Name is required').isLength({ max: 120 }).withMessage('Name is too long'),
  body('registration_number').trim()
    .matches(REGISTRATION_NUMBER_PATTERN)
    .withMessage('Registration number must be 3-40 letters, digits, hyphens or underscores'),
  body('email').trim().isEmail().withMessage('A valid email address is required').normalizeEmail({ gmail_remove_dots: false }),
  body('password').isLength({ min: 6, max: 128 }).withMessage('Password must be 6-128 characters'),
  body('department').trim().notEmpty().withMessage('Department is required').isLength({ max: 60 })
], async (req, res, next) => {
  try {
    if (sendValidationErrors(req, res)) return;

    if (!isFirebaseAdminReady) {
      return res.status(503).json({
        success: false,
        message: 'Teacher registration requires Firebase Admin configuration.'
      });
    }

    const { name, registration_number, email, password, department } = req.body;

    if (await isEmailInUse(email)) {
      return res.status(409).json({ success: false, message: 'An account with this email already exists' });
    }

    if (await isRegistrationNumberInUse(registration_number)) {
      return res.status(409).json({ success: false, message: 'User already exists' });
    }

    const newUser = {
      name,
      registration_number,
      email,
      password: await bcrypt.hash(password, BCRYPT_COST),
      department,
      year: null,
      section: null,
      role: 'teacher',
      is_active: false,
      email_verified: false,
      approval_status: 'pending',
      created_at: new Date(),
      last_login: null
    };

    try {
      await db.collection('users').doc(registration_number).create(newUser);
    } catch (createError) {
      if (createError?.code === 6 || /ALREADY_EXISTS/i.test(createError?.message || '')) {
        return res.status(409).json({ success: false, message: 'User already exists' });
      }
      throw createError;
    }

    res.status(201).json({
      success: true,
      pendingApproval: true,
      message: 'Teacher account request received. An administrator must approve it before you can sign in.'
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/auth/me
 * Get current user profile
 */
router.get('/me', authMiddleware, async (req, res, next) => {
  try {
    if (!isFirebaseAdminReady) {
      return res.status(503).json({ success: false, message: 'Current user lookup requires Firebase Admin configuration.' });
    }

    // authMiddleware always sets req.user.id (document id / registration number).
    // `uid` only exists on Firebase-token sessions, so it cannot be the primary key.
    const userId = req.user.id || req.user.uid;

    let userDoc = isValidDocId(userId)
      ? await db.collection('users').doc(String(userId)).get()
      : { exists: false };
    let usedEmailFallback = false;

    if (!userDoc.exists) {
      // Try finding by email if ID doesn't match
      if (req.user.email) {
        const snapshot = await db.collection('users').where('email', '==', req.user.email).limit(1).get();
        if (!snapshot.empty) {
          userDoc = snapshot.docs[0];
          usedEmailFallback = true;
        } else {
          return res.status(404).json({ success: false, message: 'User not found' });
        }
      } else {
        return res.status(404).json({ success: false, message: 'User not found' });
      }
    }

    const userData = userDoc.data();
    // Credentials are stripped via sanitizeUser at the response below.

    // Defence in depth, mirroring authMiddleware: the email-fallback document
    // above was not the record the session guard checked (it may be a
    // different, deactivated account that now owns this email address).
    if (userData.is_active === false) {
      return res.status(403).json({ success: false, message: 'Account is inactive', code: 'ACCOUNT_INACTIVE' });
    }

    // Same defence in depth for revocation: the fallback document was not the
    // record the guard checked, so a token issued before this account's
    // sessions were revoked must not read it. (For Firebase tokens the
    // middleware already applied this check to the fallback document; the
    // app-session iat is re-read here because attachSessionUser drops it.)
    if (usedEmailFallback) {
      const revokedAt = Date.parse(userData.sessions_revoked_at || '');
      if (!Number.isNaN(revokedAt)) {
        let issuedAt;
        try {
          const header = req.headers.authorization || '';
          issuedAt = header.startsWith('Bearer ')
            ? verifyAppSessionToken(header.substring(7)).iat
            : undefined;
        } catch (_) {
          issuedAt = undefined;
        }
        if (Number.isFinite(issuedAt) && issuedAt * 1000 < revokedAt) {
          return res.status(401).json({
            success: false,
            message: 'Session has been revoked. Please sign in again.',
            code: 'SESSION_REVOKED'
          });
        }
      }
    }

    res.json({
      success: true,
      data: { ...sanitizeUser(userData), id: userDoc.id }
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/auth/validate-session
 * Validates the current session and updates activity
 */
router.post('/validate-session', authMiddleware, async (req, res) => {
  try {
    const { sessionId, lastActivity } = req.body || {};
    // A session id is mandatory here too (as in refresh-session): without the
    // check, a missing/non-string id bootstrapped a bogus server-side session
    // under the coerced key `session:<uid>:undefined`.
    if (typeof sessionId !== 'string' || !sessionId) {
      return res.status(400).json({
        success: false,
        message: 'Session ID is required'
      });
    }
    const userId = req.user.id;
    
    // Validate session
    const validation = sessionModule.validateSession(
      userId, 
      sessionId, 
      lastActivity ? parseInt(lastActivity, 10) : null
    );

    if (!validation.valid) {
      return res.status(401).json({
        success: false,
        message: 'Session expired or invalid',
        code: 'SESSION_EXPIRED',
        reason: validation.reason
      });
    }

    // Update session activity
    sessionModule.updateSessionActivity(userId, sessionId, Date.now());

    res.json({
      success: true,
      message: 'Session is valid',
      data: {
        serverLastActivity: validation.serverLastActivity,
        remainingTime: validation.remainingTime
      }
    });
  } catch (error) {
    console.error('Session validation error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to validate session'
    });
  }
});

/**
 * POST /api/auth/refresh-session
 * Refreshes the session activity timestamp
 */
router.post('/refresh-session', authMiddleware, async (req, res) => {
  try {
    const { sessionId } = req.body || {};
    const userId = req.user.id;

    if (typeof sessionId !== 'string' || !sessionId) {
      return res.status(400).json({
        success: false,
        message: 'Session ID is required'
      });
    }

    // Refreshing must not resurrect an unknown or already timed-out session:
    // validate against the server-side record first, as validate-session does.
    const validation = sessionModule.validateSession(userId, sessionId, null);
    if (!validation.valid) {
      return res.status(401).json({
        success: false,
        message: 'Session expired or invalid',
        code: 'SESSION_EXPIRED',
        reason: validation.reason
      });
    }

    // Update session activity
    const now = Date.now();
    sessionModule.updateSessionActivity(userId, sessionId, now);

    res.json({
      success: true,
      message: 'Session refreshed',
      data: {
        serverLastActivity: now,
        remainingTime: sessionModule.SESSION_TIMEOUT_MS
      }
    });
  } catch (error) {
    console.error('Session refresh error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to refresh session'
    });
  }
});

/**
 * POST /api/auth/logout-all
 * Invalidate every session (all devices) issued to the current user before now.
 */
router.post('/logout-all', authMiddleware, async (req, res, next) => {
  try {
    if (!isFirebaseAdminReady || !isValidDocId(req.user.id)) {
      return res.status(503).json({
        success: false,
        message: 'Signing out of all devices requires the server database to be available.'
      });
    }

    const revokedAt = await revokeUserSessions(req.user.id);
    res.json({
      success: true,
      message: 'Signed out of all devices. Please sign in again.',
      data: { revokedAt }
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/auth/logout
 * End this user's sessions server-side. The web client calls this on sign-out;
 * previously the route did not exist, so a copied token stayed valid until it
 * expired. Best effort: the client signs out locally either way.
 */
router.post('/logout', authMiddleware, async (req, res, next) => {
  try {
    if (!isFirebaseAdminReady || !isValidDocId(req.user.id)) {
      // Demo / unavailable backend: nothing server-side to revoke.
      return res.json({ success: true, message: 'Signed out' });
    }

    await revokeUserSessions(req.user.id);
    res.json({ success: true, message: 'Signed out' });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
