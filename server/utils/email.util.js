/**
 * Emails are matched with an exact Firestore equality query (including Google
 * sign-in account linking), so every writer must store them in one canonical
 * form: trimmed and lower-cased.
 */
function normalizeEmail(value) {
  if (value === undefined || value === null) return null;
  const normalized = String(value).trim().toLowerCase();
  return normalized || null;
}

module.exports = { normalizeEmail };
