const jwt = require('jsonwebtoken');
const crypto = require('crypto');

// Security policy for the JWT signing secret:
// - production: JWT_SECRET MUST be set -> fail fast at boot, never fall back
//   to a guessable value (a known fallback would allow session forgery).
// - development: generate a random ephemeral secret once per boot so local
//   runs keep working without extra env setup.
if (!process.env.JWT_SECRET) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET is not set. Refusing to start in production without an explicit JWT_SECRET.');
  }
  process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('⚠️  JWT_SECRET is NOT set. Using a random ephemeral secret for this boot (dev only) — all sessions invalidate on restart. Set JWT_SECRET to persist sessions.');
}

const APP_SESSION_SECRET = process.env.JWT_SECRET;

// A publicly known or trivially short secret is as forgeable as no secret at
// all: anyone who has read .env.example can mint an admin session. Refuse to
// boot in production with one (the placeholder shipped in .env.example, other
// well-known values, or anything under 32 characters — generated secrets are
// 64 hex chars).
const KNOWN_WEAK_JWT_SECRETS = new Set([
  'your-super-secret-jwt-key-change-this-in-production',
  'test-secret',
  'jest-test-secret',
  'jwt-secret',
  'default-secret',
  'changeme',
  'secret',
  'password'
]);
if (process.env.NODE_ENV === 'production') {
  const secret = String(APP_SESSION_SECRET || '');
  if (KNOWN_WEAK_JWT_SECRETS.has(secret.trim().toLowerCase()) || secret.length < 32) {
    throw new Error('JWT_SECRET is too weak for production. Set a random JWT_SECRET of at least 32 characters (the value in .env.example is a public placeholder).');
  }
}

const APP_SESSION_EXPIRE = process.env.JWT_EXPIRE || '7d';

// Allowlist for JWT claims / mobile-parity user payloads. `portalData` is
// deliberately NOT copied: it is the fat normalized portal snapshot (marks,
// fees, raw sections; ~64KB seeded) and must never ride auth responses —
// clients fetch it via /soa/me (web) or /portal|mobile snapshot (Android).
function sanitizeUser(user = {}) {
  return {
    id: user.id || user.uid || user.registration_number || null,
    registration_number: user.registration_number || null,
    name: user.name || 'User',
    email: user.email || null,
    role: user.role || 'student',
    department: user.department || null,
    year: user.year ?? null,
    section: user.section || null,
    semester: user.semester || null,
    phone_number: user.phone_number || null,
    profile_picture: user.profile_picture || null,
    is_active: user.is_active !== false
  };
}

// Deep credential stripping for user objects that leave the server (auth
// responses, req.user). Shallow top-level stripping misses credentials stored
// under nested profile / portalData objects and case-variant keys
// (Password, passwordHash, refreshToken, ...), which a stolen session token
// would otherwise exfiltrate. Currently-used field names are matched after
// normalisation (lowercase, non-alphanumerics removed), so `portal_password`,
// `portalPassword` and `currentPassword` are all caught by the `password`
// substring rule, and any `*_secret` key by the suffix rule. Non-credential
// fields — including nested misses such as profile.registrationNumber — are
// preserved untouched. Only plain objects/arrays are recursed into; Dates and
// SDK value objects pass through by reference.
const CREDENTIAL_KEY_EXACT = new Set([
  'passwd',
  'pwd',
  'token',
  'credentials',
  'sessionsrevokedat',
  'privatekey',
  'apikey',
  'authorization',
  'cookie',
  'secretquestion',
  'securityquestion',
  'securityanswer'
]);

function isCredentialKey(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!normalized) return false;
  if (CREDENTIAL_KEY_EXACT.has(normalized)) return true;
  return normalized.includes('password')
    || normalized.includes('refreshtoken')
    || normalized.includes('accesstoken')
    || normalized.includes('idtoken')
    || normalized.includes('sessiontoken')
    || normalized.includes('feedtoken')
    || normalized.endsWith('secret');
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function redactCredentials(value, seen = new Set(), depth = 0) {
  if (Array.isArray(value)) {
    if (depth > 12 || seen.has(value)) return value;
    seen.add(value);
    const out = value.map((item) => redactCredentials(item, seen, depth + 1));
    seen.delete(value);
    return out;
  }
  if (!isPlainObject(value)) return value;
  if (depth > 12 || seen.has(value)) return value;
  seen.add(value);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (!isCredentialKey(key)) out[key] = redactCredentials(item, seen, depth + 1);
  }
  seen.delete(value);
  return out;
}

function createAppSessionToken(user, extras = {}) {
  const safeUser = sanitizeUser(user);
  return jwt.sign(
    {
      sessionType: 'iter-app',
      demoMode: Boolean(extras.demoMode),
      authMode: extras.authMode || 'app-session',
      user: safeUser
    },
    APP_SESSION_SECRET,
    {
      algorithm: 'HS256',
      issuer: 'iterasn-hub',
      audience: 'iter-native-clients',
      expiresIn: APP_SESSION_EXPIRE
    }
  );
}

function verifyAppSessionToken(token) {
  // Pin the algorithm this server signs with: without the allowlist,
  // jsonwebtoken also accepts HS384/HS512 tokens made with the shared secret.
  const payload = jwt.verify(token, APP_SESSION_SECRET, {
    algorithms: ['HS256'],
    issuer: 'iterasn-hub',
    audience: 'iter-native-clients'
  });
  // Tokens minted for another purpose under the same secret/issuer must not
  // double as API sessions, and a token with no expiry must never be honoured
  // (jwt.verify only checks `exp` when one is present). App-session tokens
  // issued here always carry sessionType and an expiry.
  if (payload.sessionType !== 'iter-app') {
    throw new Error('Not an app session token');
  }
  if (!Number.isFinite(payload.exp)) {
    throw new Error('App session token has no expiry');
  }
  return payload;
}

module.exports = {
  createAppSessionToken,
  sanitizeUser,
  verifyAppSessionToken,
  redactCredentials,
  isCredentialKey
};
