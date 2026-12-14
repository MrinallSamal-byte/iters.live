const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/auth');
const { getRecord, listRecords } = require('../services/firebase-data.service');
const { getPortalSnapshotForUser } = require('../services/soa-data.service');
const { sortTimetable } = require('../utils/date.util');

function asRegNumberString(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

// Mirrors ai.routes.js (audit F5): only server-written portal fields on the
// owner's own users doc may act as a registration-number lookup key. Token
// claims and the top-level registration_number field are client-claimed at
// open registration and must never unlock a snapshot.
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

/**
 * Portal snapshot tier, gated like the AI loader (ai.routes.js F5).
 * ownerId/ownerDoc identify the data subject whose snapshot may be read:
 * here the caller themselves for self reads. The lookup is keyed by the
 * verified owner doc id plus ONLY the owner's server-written portal
 * marker (fetched fresh via getRecord('users', ownerId) — deliberately
 * NOT passed req.user, whose portal fields are not refreshed), and the
 * returned snapshot is post-validated because the SQL tier matches
 * `user_id = $1 OR registration_number = $1` for the same key. Accepted:
 * a Firestore hit on the owner's own doc, or any tier whose registration
 * numbers include the owner's verified portal marker. Otherwise null
 * (callers fall back to the empty result, as for a missing snapshot).
 */
async function getOwnedPortalSnapshot({ ownerId, ownerDoc } = {}) {
  const resolvedOwnerId = ownerId === undefined || ownerId === null ? '' : String(ownerId);
  const resolvedOwnerDoc = ownerDoc
    || (resolvedOwnerId ? await getRecord('users', resolvedOwnerId).catch(() => null) : null);
  const verifiedPortalRegNumber = portalRegistrationNumberOf(resolvedOwnerDoc);
  const snapshot = await getPortalSnapshotForUser({
    userId: resolvedOwnerId || undefined,
    registrationNumber: verifiedPortalRegNumber
  }).catch(() => null);
  if (!snapshot) return null;
  const isOwnSnapshotDoc = Boolean(
    resolvedOwnerId && snapshot.source === 'firestore' && String(snapshot.userId || '') === resolvedOwnerId
  );
  const matchesVerifiedReg = Boolean(
    verifiedPortalRegNumber && snapshotRegNumbersOf(snapshot).includes(verifiedPortalRegNumber)
  );
  return isOwnSnapshotDoc || matchesVerifiedReg ? snapshot : null;
}

router.get('/', authMiddleware, async (req, res, next) => {
  try {
    let timetable = [];

    if (req.user.role === 'student') {
      timetable = await listRecords('timetable', {
        filters: [
          { field: 'department', value: req.user.department },
          { field: 'year', value: req.user.year },
          { field: 'section', value: req.user.section }
        ]
      });

      if (timetable.length === 0) {
        // Snapshot owner is the caller themselves (verified doc id);
        // never req.user.registration_number (token/stored claim).
        const snapshot = await getOwnedPortalSnapshot({ ownerId: req.user.id });
        timetable = snapshot?.normalizedData?.timetable || [];
      }
    } else if (req.user.role === 'teacher') {
      timetable = await listRecords('timetable', {
        filters: [{ field: 'teacher_id', value: req.user.id }]
      });
    }

    res.json({ success: true, data: sortTimetable(timetable) });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
