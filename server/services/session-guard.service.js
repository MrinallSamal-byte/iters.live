/**
 * Session guard
 *
 * App session tokens are self-contained JWTs (valid for days). Without a
 * server-side check, deactivating a user, demoting an admin, or forcing a
 * logout would have no effect until the token expired. This guard re-checks
 * the live user record on every authenticated request, with a short in-process
 * cache so it costs at most one document read per user per TTL window.
 *
 * Rules applied to a valid token:
 *   1. account `is_active === false`                       -> denied ("inactive")
 *   2. token issued before `sessions_revoked_at`           -> denied ("revoked")
 *   3. otherwise the live role/department/etc. replace the stale token claims
 *
 * Demo-mode tokens and users without a stored record (e.g. portal-only
 * sessions) are passed through unchanged. If the lookup itself fails the
 * request is allowed (fail-open): the token is cryptographically valid and a
 * datastore outage should not log everybody out.
 */

const NodeCache = require('node-cache');
const { getRecord, updateRecord } = require('./firebase-data.service');

const LIVE_USER_TTL_SECONDS = Math.max(1, Number(process.env.SESSION_GUARD_TTL_SECONDS) || 30);

const liveUserCache = new NodeCache({
  stdTTL: LIVE_USER_TTL_SECONDS,
  checkperiod: 60,
  useClones: false
});

const MISSING = Object.freeze({ missing: true });

// Claims that may be refreshed from the stored record. Credentials and any
// other stored fields are deliberately excluded.
const LIVE_FIELDS = [
  'role',
  'department',
  'year',
  'section',
  'semester',
  'name',
  'email',
  'phone_number',
  'profile_picture'
];

// Explicit-null semantics per live field — what `field: null` in the stored
// record means when the token still carries a claim for it:
//
//   field           record null means            evidence
//   --------------  ---------------------------  ----------------------------------
//   department      CLEARED: wipe token claim    admin PATCH /users/:id stores
//                                                `department || null` as an
//                                                intentional clear
//                                                (admin.routes.js PATCH handler)
//   role            absent: keep token claim    admin PATCH only accepts a
//                                                validated enum value
//   name            absent: keep token claim    admin/user updates reject empty
//                                                names; never written as null
//   email           absent: keep token claim    admin PATCH only accepts a
//                                                validated address
//   year            absent: keep token claim    registration writes `null` as
//                                                the not-yet-known default
//                                                (auth.routes.js register paths)
//   section         absent: keep token claim    same registration default
//   semester        absent: keep token claim    no update path clears it;
//                                                null is a creation default
//   phone_number    absent: keep token claim    creation writes null default
//                                                (admin create `phone || null`)
//   profile_picture absent: keep token claim    Google sign-up writes
//                                                `picture || null`, so null is
//                                                routine, not a clear
//
// Only `department` has an admin update path that intentionally clears the
// field to null, so it is the only field whose explicit null wipes the stale
// token claim. For every other live field a null is indistinguishable from
// "never set" on legacy records and must not erase the token claim (e.g. a
// Google picture) until the next login.
const NULL_CLEARS_CLAIM_FIELDS = new Set(['department']);

function userIdOf(user) {
  return user?.id || user?.uid || user?.registration_number || null;
}

async function loadLiveUser(userId) {
  const key = String(userId);
  const cached = liveUserCache.get(key);
  if (cached !== undefined) {
    return cached === MISSING ? null : cached;
  }

  const record = await getRecord('users', key, { preferRealtime: false });
  liveUserCache.set(key, record || MISSING);
  return record || null;
}

function invalidateLiveUser(userId) {
  if (userId === undefined || userId === null) return;
  liveUserCache.del(String(userId));
}

function clearLiveUserCache() {
  liveUserCache.flushAll();
}

/**
 * Decide whether a verified app-session token may still be used.
 *
 * @param {object} sessionUser   user claims embedded in the token
 * @param {object} tokenPayload  decoded JWT payload (needs `iat`, `demoMode`)
 * @returns {Promise<{allowed: boolean, reason?: string, user?: object}>}
 */
async function evaluateSession(sessionUser, tokenPayload = {}) {
  if (!sessionUser) {
    return { allowed: false, reason: 'invalid' };
  }

  if (tokenPayload.demoMode) {
    return { allowed: true, user: sessionUser };
  }

  const userId = userIdOf(sessionUser);
  if (!userId) {
    return { allowed: true, user: sessionUser };
  }

  let record;
  try {
    record = await loadLiveUser(userId);
  } catch (error) {
    console.warn(`Session guard lookup failed for ${userId}; allowing request: ${error.message}`);
    return { allowed: true, user: sessionUser };
  }

  if (!record) {
    return { allowed: true, user: sessionUser };
  }

  if (record.is_active === false) {
    return { allowed: false, reason: 'inactive' };
  }

  const revokedAt = Date.parse(record.sessions_revoked_at || '');
  if (!Number.isNaN(revokedAt) && Number.isFinite(tokenPayload.iat)
    && tokenPayload.iat * 1000 < revokedAt) {
    return { allowed: false, reason: 'revoked' };
  }

  const user = { ...sessionUser };
  for (const field of LIVE_FIELDS) {
    // An explicit null clears the token claim only for fields with an
    // intentional admin-clear path (NULL_CLEARS_CLAIM_FIELDS, currently just
    // department). For all other fields null means "absent" (legacy records
    // carry routine creation-default nulls), so the token claim survives —
    // exactly like a field that is absent altogether.
    if (record[field] === undefined) continue;
    if (record[field] === null && !NULL_CLEARS_CLAIM_FIELDS.has(field)) continue;
    user[field] = record[field];
  }
  return { allowed: true, user };
}

/**
 * Invalidate every token issued before now for this user.
 * Returns the ISO timestamp that was stored.
 */
async function revokeUserSessions(userId) {
  const revokedAt = new Date().toISOString();
  // updateRecord merge-sets, so revoking a missing user would create a stub
  // document carrying only the revocation stamp (which then blocks that
  // registration number forever). Nothing exists to revoke for such a user.
  const existing = await getRecord('users', userId, { preferRealtime: false });
  if (existing) {
    await updateRecord('users', userId, { sessions_revoked_at: revokedAt });
  }
  invalidateLiveUser(userId);
  return revokedAt;
}

module.exports = {
  LIVE_USER_TTL_SECONDS,
  evaluateSession,
  invalidateLiveUser,
  clearLiveUserCache,
  revokeUserSessions
};
