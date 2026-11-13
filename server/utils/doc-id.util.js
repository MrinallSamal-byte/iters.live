const crypto = require('crypto');

/**
 * A deterministic, path-safe Firestore document id for a natural key such as
 * (student, subject, date). Creating with this id (exclusively) makes "one record
 * per natural key" a database guarantee: a double-click or two teachers saving the
 * same row at once cannot both insert, which a find-then-create check cannot promise.
 * Subjects and exam names contain spaces and slashes, hence the hash.
 */
function compositeDocId(prefix, ...parts) {
  const digest = crypto.createHash('sha1').update(parts.map((part) => String(part ?? '')).join('\u0000')).digest('hex');
  return `${prefix}_${digest.slice(0, 32)}`;
}

function isAlreadyExists(error) {
  return error?.code === 6 || /ALREADY_EXISTS/i.test(error?.message || '');
}

module.exports = { compositeDocId, isAlreadyExists };
