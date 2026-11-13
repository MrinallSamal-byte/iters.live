/**
 * Registration and admin user creation also create a Firebase Auth user whose
 * uid is the registration number. Those Auth credentials are independent of the
 * password hash stored in Firestore, so changing a password (or deactivating a
 * user) in Firestore alone leaves the old credential able to mint Firebase ID
 * tokens. These helpers keep the two in step.
 *
 * Best effort by design: a user created by Google sign-in or in demo mode has no
 * Auth password user, and the Firestore change has already been committed.
 */
const { auth, isFirebaseAdminReady } = require('../database/firebase');

async function runBestEffort(label, uid, fn) {
  if (!isFirebaseAdminReady || !uid || typeof fn !== 'function') return false;
  try {
    await fn(String(uid));
    return true;
  } catch (error) {
    // auth/user-not-found is expected for accounts that never had an Auth user.
    if (error?.code !== 'auth/user-not-found') {
      console.warn(`Firebase Auth ${label} failed for ${uid}: ${error.message}`);
    }
    return false;
  }
}

function setFirebaseAuthPassword(uid, password) {
  return runBestEffort('password update', uid,
    typeof auth?.updateUser === 'function' ? (id) => auth.updateUser(id, { password }) : null);
}

function revokeFirebaseRefreshTokens(uid) {
  return runBestEffort('token revocation', uid,
    typeof auth?.revokeRefreshTokens === 'function' ? (id) => auth.revokeRefreshTokens(id) : null);
}

module.exports = { setFirebaseAuthPassword, revokeFirebaseRefreshTokens };
