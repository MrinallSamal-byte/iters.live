const firebase = require('../database/firebase');
const { redactCredentials } = require('../utils/app-session');

const { db, realtimeDb, isFirebaseAdminReady, isRealtimeDbReady } = firebase;

// Firestore allows at most 30 values in an `in` clause.
const MAX_IN_VALUES = 30;

// Explicit list limits are clamped so a negative/huge limit smuggled in via a
// query param cannot widen a read. An omitted limit (null/undefined) stays
// unbounded: internal callers rely on it and paginate themselves. The cap
// matches the largest route-level page size (admin users, MAX_PAGE_SIZE).
const MAX_LIST_LIMIT = 5000;
const MAX_LIST_OFFSET = 5000;

// Filter/order fieldnames reach Firestore `where()`/`orderBy()` verbatim, so
// only plain identifiers may be pushed down (or matched in memory). Dotted
// paths, spaces, `__name__` and prototype-touching names are rejected.
// Every field used by routes/services today matches this pattern.
const FIELD_NAME_RE = /^[A-Za-z0-9_]+$/;
const MAX_FIELD_NAME_LENGTH = 128;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// Operators the in-memory matcher understands. Anything else is invalid and
// fails closed (matches nothing) instead of being silently ignored.
const KNOWN_FILTER_OPS = new Set(['==', '!=', 'in', 'contains', 'array-contains', '>=', '<=', '>', '<']);
// Operators allowed to reach Firestore `where()`: `==` plus the bounded,
// scalar-only `in` (<=30 values) and `array-contains` whose semantics match
// the in-memory matcher exactly. Ranges, `contains` and unknown ops are
// never pushed down; they are applied in memory only. The one `!=` form
// that IS pushed down is the existence filter (`field != null`, see
// isExistenceFilter): Firestore matches exactly the documents where the
// field exists and is not null, and applyFilters special-cases it to the
// same meaning (a plain `!== null` would wrongly include missing fields).
const PUSHABLE_FILTER_OPS = new Set(['==', 'in', 'array-contains']);

function isDangerousKey(key) {
  return DANGEROUS_KEYS.has(key);
}

function isSafeFieldName(field) {
  return typeof field === 'string'
    && field.length >= 1
    && field.length <= MAX_FIELD_NAME_LENGTH
    && FIELD_NAME_RE.test(field)
    && !DANGEROUS_KEYS.has(field)
    && field !== '__name__';
}

function isScalarFilterValue(value) {
  return value === null
    || typeof value === 'string'
    || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value));
}

/**
 * Existence filter: `{ field, op: '!=', value: null }` matches documents
 * where `field` exists and is not null. This is Firestore's `!= null`
 * semantics and the only `!=` form that may be pushed down. The document
 * id is excluded: a stored `id` field and the document path can diverge,
 * and every document has a path, so `id != null` is not an existence test.
 */
function isExistenceFilter(filter) {
  return Boolean(filter)
    && filter.op === '!='
    && filter.value === null
    && isSafeFieldName(filter.field)
    && filter.field !== 'id';
}

/**
 * Validate caller-built filters. Returns sanitized {field, op, value}
 * copies (extra keys dropped) plus `invalid: true` when any filter carries
 * an unsafe field, an unknown operator, a dangerous own key
 * (__proto__/constructor/prototype, as arriving from a JSON body), or is
 * not a plain object. Callers must fail closed on `invalid` — never drop
 * the filter and widen the read.
 */
function sanitizeFilters(filters) {
  if (filters === undefined || filters === null) {
    return { filters: [], invalid: false };
  }
  if (!Array.isArray(filters)) {
    return { filters: [], invalid: true };
  }
  const sanitized = [];
  let invalid = false;
  for (const filter of filters) {
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
      invalid = true;
      continue;
    }
    if (Object.keys(filter).some(isDangerousKey)) {
      invalid = true;
      continue;
    }
    const field = filter.field;
    const op = filter.op === undefined ? '==' : filter.op;
    if (!isSafeFieldName(field) || typeof op !== 'string' || !KNOWN_FILTER_OPS.has(op)) {
      invalid = true;
      continue;
    }
    sanitized.push({ field, op, value: filter.value });
  }
  return { filters: sanitized, invalid };
}

/**
 * Normalise an explicit list limit: null/undefined stays null (unbounded),
 * NaN and negatives clamp to 0 (empty result, never slice-from-end), huge
 * and infinite values clamp to MAX_LIST_LIMIT, fractions floor (matching
 * the legacy `slice(0, 2.5)` -> 2 rows behaviour).
 */
function normalizeListLimit(limit) {
  if (limit === undefined || limit === null) return null;
  const value = Number(limit);
  if (Number.isNaN(value)) return 0;
  if (!Number.isFinite(value)) return MAX_LIST_LIMIT;
  return Math.min(MAX_LIST_LIMIT, Math.max(0, Math.floor(value)));
}

function normalizeListOffset(offset) {
  if (offset === undefined || offset === null) return 0;
  const value = Number(offset);
  if (Number.isNaN(value)) return 0;
  if (!Number.isFinite(value)) return MAX_LIST_OFFSET;
  return Math.min(MAX_LIST_OFFSET, Math.max(0, Math.floor(value)));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeStoredValue(value) {
  if (value === undefined) return null;
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value?.toDate === 'function') {
    try {
      return value.toDate().toISOString();
    } catch (_) {
      return value;
    }
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeStoredValue(item));
  }
  if (isPlainObject(value)) {
    return Object.entries(value).reduce((acc, [key, item]) => {
      // Never carry prototype-touching keys into a stored document or a
      // merged record, at any depth: `acc['__proto__'] = obj` would set
      // acc's prototype instead of a field, and persisting such keys lets
      // later merges/spreads downstream re-introduce them.
      if (isDangerousKey(key)) return acc;
      const normalized = normalizeStoredValue(item);
      if (normalized !== undefined) {
        acc[key] = normalized;
      }
      return acc;
    }, {});
  }
  return value;
}

/**
 * Remove top-level `undefined` values so a partial update never wipes a field
 * the caller simply did not provide.
 */
function stripUndefined(payload = {}) {
  return Object.entries(payload || {}).reduce((acc, [key, value]) => {
    if (value !== undefined && !isDangerousKey(key)) acc[key] = value;
    return acc;
  }, {});
}

/**
 * Document ids that Firestore (and the RTDB mirror) can address safely.
 * Rejecting everything else lets callers treat hostile/garbled ids as
 * "not found" instead of surfacing a 500 from the SDK.
 */
function isValidDocId(id) {
  if (id === undefined || id === null) return false;
  const value = String(id);
  if (value.length === 0 || Buffer.byteLength(value, 'utf8') > 1500) return false;
  if (value === '.' || value === '..') return false;
  if (value.includes('/')) return false;
  if (/^__.*__$/.test(value)) return false;
  return true;
}

function isValidRealtimeKey(id) {
  return isValidDocId(id) && !/[.#$\[\]]/.test(String(id));
}

function toComparableValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value?.toDate === 'function') {
    try {
      return value.toDate().getTime();
    } catch (_) {
      return null;
    }
  }
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);
  if (!Number.isNaN(parsed) && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return parsed;
  }
  if (typeof value === 'string') return value.toLowerCase();
  return value;
}

function applyFilters(records, filters = []) {
  const { filters: safeFilters, invalid } = sanitizeFilters(filters);
  // Fail closed: an unknown operator or unsafe field must never degrade
  // into "ignore this filter" (the previous default) and widen the result.
  if (invalid) return [];
  return records.filter((record) => safeFilters.every((filter) => {
    const { field, op = '==', value } = filter;
    const actual = record?.[field];

    switch (op) {
      case '==':
        return actual === value;
      case '!=':
        // Existence form: missing (undefined) and explicit null both fail,
        // matching Firestore `where(field, '!=', null)`. The generic
        // `actual !== value` would include missing fields (undefined !==
        // null), which is exactly the divergence this filter exists to fix.
        if (value === null) return actual !== undefined && actual !== null;
        return actual !== value;
      case 'in':
        return Array.isArray(value) && value.includes(actual);
      case 'contains':
        return String(actual || '').toLowerCase().includes(String(value || '').toLowerCase());
      case 'array-contains':
        return Array.isArray(actual) && actual.includes(value);
      case '>=':
        return toComparableValue(actual) >= toComparableValue(value);
      case '<=':
        return toComparableValue(actual) <= toComparableValue(value);
      case '>':
        return toComparableValue(actual) > toComparableValue(value);
      case '<':
        return toComparableValue(actual) < toComparableValue(value);
      default:
        // Unreachable: sanitizeFilters only admits KNOWN_FILTER_OPS.
        return false;
    }
  }));
}

function applyOrdering(records, orderBy = []) {
  if (!Array.isArray(orderBy) || orderBy.length === 0) {
    return [...records];
  }

  // Drop order entries whose field is not a plain identifier: reading
  // record['__proto__']/record['constructor'] or a dotted path would never
  // match the stored shape the caller expects. Dropping (not failing)
  // only changes sort order, never which records are returned.
  const safeOrderBy = orderBy
    .map((order) => (typeof order === 'string'
      ? { field: order, direction: 'asc' }
      : { field: order?.field, direction: order?.direction || 'asc' }))
    .filter((order) => isSafeFieldName(order.field));
  if (safeOrderBy.length === 0) {
    return [...records];
  }

  return [...records].sort((left, right) => {
    for (const { field, direction } of safeOrderBy) {
      const leftValue = toComparableValue(left?.[field]);
      const rightValue = toComparableValue(right?.[field]);

      if (leftValue === rightValue) continue;
      if (leftValue === null) return direction === 'desc' ? 1 : -1;
      if (rightValue === null) return direction === 'desc' ? -1 : 1;
      if (leftValue < rightValue) return direction === 'desc' ? 1 : -1;
      if (leftValue > rightValue) return direction === 'desc' ? -1 : 1;
    }

    return 0;
  });
}

/**
 * Decide which filters Firestore can evaluate server-side with identical
 * semantics to the in-memory matcher (strict equality, `in`, array-contains,
 * and the `!= null` existence form). Everything else (ranges, `contains`,
 * other `!=` forms) is still applied in memory.
 *
 * Returns the filters to push down. The caller always re-applies *all* filters
 * in memory afterwards, so pushdown can only ever shrink the read set.
 */
function planPushdown(filters = []) {
  const { filters: safeFilters } = sanitizeFilters(filters);
  const pushable = [];
  for (const filter of safeFilters) {
    const { field, op = '==', value } = filter;
    if (isExistenceFilter(filter)) {
      pushable.push({ field, op, value: null });
      continue;
    }
    if (!PUSHABLE_FILTER_OPS.has(op)) continue;

    if (field === 'id') {
      // Document id lives in the doc path, not necessarily in the stored data.
      if (op === '==' && isValidDocId(value)) {
        pushable.push({ field, op, value: String(value) });
      } else if (op === 'in' && Array.isArray(value)) {
        // Ids that can never be document ids cannot match; drop them from the query.
        const ids = value.map(String).filter(isValidDocId);
        if (ids.length > 0 && ids.length <= MAX_IN_VALUES) {
          pushable.push({ field, op, value: ids });
        }
      }
      continue;
    }

    if (op === '==' && isScalarFilterValue(value)) {
      pushable.push({ field, op, value });
    } else if (op === 'in' && Array.isArray(value) && value.length > 0 && value.length <= MAX_IN_VALUES
      && value.every(isScalarFilterValue)) {
      pushable.push({ field, op, value });
    } else if (op === 'array-contains' && isScalarFilterValue(value)) {
      pushable.push({ field, op, value });
    }
  }
  return pushable;
}

/**
 * True when an `id ==` filter carries a value that can never be a document id
 * (so the result set is provably empty and no read is needed).
 */
function hasUnmatchableIdFilter(filters = []) {
  if (!Array.isArray(filters)) return false;
  return filters.some((filter) => {
    if (!filter || filter.field !== 'id') return false;
    const op = filter.op || '==';
    if (op === '==') return !isValidDocId(filter.value);
    if (op === 'in') return !Array.isArray(filter.value) || !filter.value.some((id) => isValidDocId(id));
    return false;
  });
}

/**
 * Normalise a single-entry `orderBy` for Firestore pushdown, or return null
 * when the in-memory comparator (applyOrdering) cannot be matched safely.
 * Multi-field orders, the document id (stored `id` field vs document path),
 * nested paths and direction spellings the in-memory comparator would treat
 * differently all stay in memory.
 */
function normalizeSingleOrderBy(orderBy) {
  if (!Array.isArray(orderBy) || orderBy.length !== 1) return null;
  const [order] = orderBy;
  const field = typeof order === 'string' ? order : order?.field;
  const rawDirection = typeof order === 'string' || order?.direction == null ? 'asc' : order.direction;
  if (rawDirection !== 'asc' && rawDirection !== 'ascending' && rawDirection !== 'desc') return null;
  // isSafeFieldName rejects empty/dotted/spaced names, `__name__` and
  // prototype-touching names; `id` additionally stays in memory because
  // the stored `id` field and the document path can diverge.
  if (!isSafeFieldName(field) || field === 'id') {
    return null;
  }
  return { field, direction: rawDirection === 'desc' ? 'desc' : 'asc' };
}

/**
 * Plan an ordered+limited Firestore pushdown, or return null to keep the
 * scan+sort+slice path. Pushdown happens ONLY when:
 *  - there is exactly one order field and a positive integer limit (without a
 *    limit there is nothing to save, and slice-then-sort would be wrong), and
 *  - every filter is a pushable `==` on a non-id field, so Firestore returns
 *    exactly the filtered set applyFilters would. Non-pushable filters
 *    (contains/ranges/!=, including the `!= null` existence form used by
 *    countRecords callers) or `in`/`array-contains`/`id` filters would make a
 *    server-side limit drop matches that sort past the limit server-side.
 * A missing composite index makes the ordered query throw in prod; the
 * caller catches that and falls back (see listFromFirestoreOrdered).
 */
function planOrderedPushdown(filters = [], orderBy = [], limit = null) {
  const order = normalizeSingleOrderBy(orderBy);
  if (!order || !Array.isArray(filters) || limit == null) return null;
  const limitValue = Number(limit);
  if (!Number.isInteger(limitValue) || limitValue <= 0) return null;
  if (hasUnmatchableIdFilter(filters)) return null;
  const pushable = planPushdown(filters);
  if (pushable.length !== filters.length) return null;
  if (pushable.some((filter) => filter.field === 'id' || filter.op !== '==')) return null;
  return { pushable, orderBy: order, limit: Math.min(limitValue, MAX_LIST_LIMIT) };
}

const orderedPushdownWarnings = new Set();

function warnOrderedPushdownFallbackOnce(key, collectionName, error) {
  if (orderedPushdownWarnings.has(key)) return;
  orderedPushdownWarnings.add(key);
  console.warn(`Firestore ordered query pushdown failed for ${collectionName}, scanning instead: ${error.message}`);
}

function buildFirestoreQuery(collectionName, pushable, orderedPlan = null) {
  let query = db.collection(collectionName);
  for (const filter of pushable) {
    // Defence in depth: only allowlisted operators and plain field names
    // may ever reach `where()`, whatever the caller of this helper passed.
    // The single `!=` allowed through is the `!= null` existence form.
    if (!filter || (!PUSHABLE_FILTER_OPS.has(filter.op) && !isExistenceFilter(filter)) || !isSafeFieldName(filter.field)) {
      return null;
    }
    if (filter.field === 'id') {
      const documentId = firebase.admin?.firestore?.FieldPath?.documentId?.();
      if (!documentId) return null;
      query = query.where(documentId, filter.op, filter.value);
    } else {
      query = query.where(filter.field, filter.op, filter.value);
    }
  }
  if (orderedPlan?.orderBy) {
    if (!isSafeFieldName(orderedPlan.orderBy.field) || orderedPlan.orderBy.field === 'id') return null;
    if (typeof query.orderBy !== 'function') {
      throw new Error('Firestore query does not support orderBy');
    }
    query = query.orderBy(orderedPlan.orderBy.field, orderedPlan.orderBy.direction);
    if (orderedPlan.limit != null) {
      if (typeof query.limit !== 'function') {
        throw new Error('Firestore query does not support limit');
      }
      query = query.limit(orderedPlan.limit);
    }
  }
  return query;
}

// Credential-bearing fields must never leave Firestore: the Realtime Database
// mirror has its own (often looser) access rules. Redaction is deep and
// case/separator-insensitive (utils/app-session redactCredentials), so nested
// profile/portalData credentials and array-nested secrets are stripped too —
// a shallow top-level denylist missed those. This applies ONLY to the mirror
// payload: primary Firestore writes/reads keep e.g. password_hash, which
// password login verifies against. normalizeStoredValue above has already
// dropped dangerous (__proto__/constructor/prototype) keys at any depth.
function sanitizeForMirror(payload) {
  const normalized = normalizeStoredValue(payload);
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) return normalized;
  return redactCredentials(normalized);
}

async function mirrorToRealtime(collectionName, id, payload) {
  if (!isRealtimeDbReady || !isValidRealtimeKey(id)) return;
  await realtimeDb.ref(`app_data/${collectionName}/${id}`).set(sanitizeForMirror(payload));
}

async function removeRealtimeMirror(collectionName, id) {
  if (!isRealtimeDbReady || !isValidRealtimeKey(id)) return;
  await realtimeDb.ref(`app_data/${collectionName}/${id}`).remove();
}

/**
 * Fire-and-forget mirror write. The mirror is best-effort (Firestore is the
 * source of truth) but a failure must be visible in the logs.
 */
function mirrorInBackground(collectionName, id, payload) {
  if (!isRealtimeDbReady) return;
  Promise.resolve()
    .then(() => mirrorToRealtime(collectionName, id, payload))
    .catch((error) => {
      console.warn(`RTDB mirror write failed for ${collectionName}/${id}: ${error.message}`);
    });
}

async function listFromRealtime(collectionName) {
  if (!isRealtimeDbReady) return [];

  const snapshot = await realtimeDb.ref(`app_data/${collectionName}`).once('value');
  const value = snapshot.val();
  if (!value || typeof value !== 'object') return [];

  return Object.entries(value).map(([id, item]) => ({
    id,
    ...normalizeStoredValue(item)
  }));
}

function mapSnapshot(snapshot) {
  return snapshot.docs.map((doc) => ({
    id: doc.id,
    ...normalizeStoredValue(doc.data())
  }));
}

async function listFromFirestore(collectionName, filters = []) {
  if (!isFirebaseAdminReady) return [];
  if (hasUnmatchableIdFilter(filters)) return [];

  const pushable = planPushdown(filters);
  if (pushable.length > 0) {
    try {
      const query = buildFirestoreQuery(collectionName, pushable);
      if (query) {
        return mapSnapshot(await query.get());
      }
    } catch (error) {
      // Typically a missing composite index (FAILED_PRECONDITION). Correctness
      // beats efficiency: fall back to a scan and let the in-memory filters run.
      console.warn(`Firestore query pushdown failed for ${collectionName}, scanning instead: ${error.message}`);
    }
  }

  return mapSnapshot(await db.collection(collectionName).get());
}

/**
 * Attempt the ordered+limited query planned by planOrderedPushdown.
 * Returns the records, or null when pushdown is unavailable (unready
 * Firebase, a query implementation without orderBy/limit, or a missing
 * composite index surfacing as FAILED_PRECONDITION) so listRecords falls
 * back to the existing scan+sort+slice behaviour. The fallback warning is
 * logged once per collection/order/filter shape.
 */
async function listFromFirestoreOrdered(collectionName, plan) {
  if (!isFirebaseAdminReady) return null;
  try {
    const query = buildFirestoreQuery(collectionName, plan.pushable, plan);
    if (!query) return null;
    return mapSnapshot(await query.get());
  } catch (error) {
    const key = [collectionName, plan.orderBy.field, plan.orderBy.direction, JSON.stringify(plan.pushable)].join('|');
    warnOrderedPushdownFallbackOnce(key, collectionName, error);
    return null;
  }
}

/**
 * List records. Filters are pushed down to Firestore where semantics match, so
 * a per-student read no longer downloads the entire collection.
 *
 * Firestore is authoritative. The RTDB mirror is only consulted when the
 * caller explicitly asks for it (`preferRealtime: true`) because the mirror is
 * written best-effort and can be incomplete.
 */
async function listRecords(collectionName, options = {}) {
  const { filters = [], orderBy = [], limit = null, offset = 0, preferRealtime = false } = options || {};
  // Fail closed before any read: an unvalidated operator/field must not
  // reach Firestore `where()` and must not degrade into an unfiltered read.
  const { filters: safeFilters, invalid } = sanitizeFilters(filters);
  if (invalid) return [];
  const normalizedLimit = normalizeListLimit(limit);
  const normalizedOffset = normalizeListOffset(offset);
  if (normalizedLimit === 0) return [];
  let records = [];

  if (preferRealtime) {
    records = await listFromRealtime(collectionName);
  }

  if (records.length === 0) {
    let orderedRecords = null;
    if (!preferRealtime && normalizedOffset === 0) {
      // Safe-support pushdown: `.orderBy().limit()` is attempted only when
      // planOrderedPushdown proves the filtered set matches server-side, and
      // any failure (missing index, no orderBy support) falls back to the
      // exact scan+sort+slice path below. Results are still re-filtered,
      // re-ordered and sliced in memory under both paths. An offset skips
      // this path: a server-side limit would have to be limit+offset.
      const orderedPlan = planOrderedPushdown(safeFilters, orderBy, normalizedLimit);
      if (orderedPlan) {
        orderedRecords = await listFromFirestoreOrdered(collectionName, orderedPlan);
      }
    }
    records = orderedRecords ?? await listFromFirestore(collectionName, safeFilters);
  }

  const filtered = applyOrdering(applyFilters(records, safeFilters), orderBy);
  if (normalizedLimit == null && normalizedOffset === 0) return filtered;
  return filtered.slice(normalizedOffset, normalizedLimit == null ? undefined : normalizedOffset + normalizedLimit);
}

async function getRecord(collectionName, id, options = {}) {
  const { preferRealtime = false } = options;

  if (!isValidDocId(id)) return null;

  if (preferRealtime && isRealtimeDbReady && isValidRealtimeKey(id)) {
    const snapshot = await realtimeDb.ref(`app_data/${collectionName}/${id}`).once('value');
    if (snapshot.exists()) {
      return {
        id: String(id),
        ...normalizeStoredValue(snapshot.val())
      };
    }
  }

  if (!isFirebaseAdminReady) return null;

  const doc = await db.collection(collectionName).doc(String(id)).get();
  if (!doc.exists) return null;

  const record = {
    id: doc.id,
    ...normalizeStoredValue(doc.data())
  };

  mirrorInBackground(collectionName, doc.id, record);
  return record;
}

/**
 * Create a record. With `options.exclusive` the write fails with an
 * ALREADY_EXISTS error (code 6) instead of silently overwriting, which makes
 * "create if absent" atomic.
 */
async function createRecord(collectionName, payload, options = {}) {
  if (!isFirebaseAdminReady) {
    throw new Error('Firebase Admin SDK is not initialized');
  }

  const id = String(options.id || db.collection(collectionName).doc().id);
  if (!isValidDocId(id)) {
    const error = new Error('Invalid record id');
    error.statusCode = 400;
    throw error;
  }

  const record = normalizeStoredValue({
    id,
    created_at: new Date().toISOString(),
    ...payload
  });

  if (options.exclusive) {
    await db.collection(collectionName).doc(id).create(record);
  } else {
    await db.collection(collectionName).doc(id).set(record);
  }
  mirrorInBackground(collectionName, id, record);
  return record;
}

async function setRecord(collectionName, id, payload, options = {}) {
  if (!isFirebaseAdminReady) {
    throw new Error('Firebase Admin SDK is not initialized');
  }

  if (!isValidDocId(id)) {
    const error = new Error('Invalid record id');
    error.statusCode = 400;
    throw error;
  }

  const recordId = String(id);
  const merge = Boolean(options.merge);
  const current = merge ? await getRecord(collectionName, recordId, { preferRealtime: false }) : null;
  const merged = normalizeStoredValue({
    ...(merge ? current : {}),
    ...(merge ? stripUndefined(payload) : payload),
    id: recordId,
    updated_at: new Date().toISOString()
  });

  await db.collection(collectionName).doc(recordId).set(merged, { merge });
  mirrorInBackground(collectionName, recordId, merged);
  return merged;
}

async function updateRecord(collectionName, id, payload) {
  return setRecord(collectionName, id, payload, { merge: true });
}

async function deleteRecord(collectionName, id) {
  if (!isFirebaseAdminReady) {
    throw new Error('Firebase Admin SDK is not initialized');
  }

  if (!isValidDocId(id)) return;

  const recordId = String(id);
  await db.collection(collectionName).doc(recordId).delete();
  await removeRealtimeMirror(collectionName, recordId).catch((error) => {
    console.warn(`RTDB mirror delete failed for ${collectionName}/${recordId}: ${error.message}`);
  });
}

async function findOne(collectionName, options = {}) {
  const [record] = await listRecords(collectionName, {
    ...options,
    limit: 1
  });
  return record || null;
}

/**
 * Count matching records. When every filter can be evaluated by Firestore this
 * uses a server-side count aggregation (no documents are downloaded).
 *
 * An existence filter (`{ field, op: '!=', value: null }`) counts only
 * documents where the field exists and is not null, both in the aggregation
 * (`where(field, '!=', null)`) and in the in-memory fallback (applyFilters).
 * Ordered-pagination callers whose page fetch uses Firestore `orderBy(field)`
 * add it to the count filters: orderBy never returns documents missing the
 * field, so without it the total would count unreachable rows and inflate
 * totalPages. (The in-memory list fallback still returns such legacy rows,
 * sorted last; only the pushed total is existence-scoped.)
 */
async function countRecords(collectionName, options = {}) {
  const { filters = [] } = options || {};
  const { filters: safeFilters, invalid } = sanitizeFilters(filters);
  if (invalid) return 0;

  if (isFirebaseAdminReady && !hasUnmatchableIdFilter(safeFilters)) {
    const pushable = planPushdown(safeFilters);
    const everyFilterPushed = pushable.length === safeFilters.length;
    if (everyFilterPushed) {
      try {
        const query = pushable.length > 0
          ? buildFirestoreQuery(collectionName, pushable)
          : db.collection(collectionName);
        if (query && typeof query.count === 'function') {
          const aggregate = await query.count().get();
          const total = Number(aggregate.data().count);
          if (Number.isFinite(total)) return total;
        }
      } catch (error) {
        console.warn(`Firestore count aggregation failed for ${collectionName}, counting in memory: ${error.message}`);
      }
    }
  }

  const records = await listRecords(collectionName, { ...options, filters: safeFilters });
  return records.length;
}

/**
 * Rebuild the RTDB mirror of one collection from Firestore (the source of
 * truth). The mirror is written best-effort on each save, so a failed write
 * leaves it incomplete; this is the repair.
 */
async function syncRealtimeMirror(collectionName) {
  if (!isRealtimeDbReady) return { enabled: false, synced: 0 };

  const records = await listFromFirestore(collectionName);
  const payload = {};
  for (const record of records) {
    // isValidRealtimeKey already rejects `__proto__`-shaped ids; the
    // explicit dangerous-key check keeps `payload[id] = ...` from ever
    // invoking the __proto__ setter on the accumulator.
    if (isValidRealtimeKey(record.id) && !isDangerousKey(String(record.id))) {
      payload[record.id] = sanitizeForMirror(record);
    }
  }

  const synced = Object.keys(payload).length;
  await realtimeDb.ref(`app_data/${collectionName}`).set(synced > 0 ? payload : null);
  return { enabled: true, synced };
}

/**
 * Run `work` inside a Firestore transaction with a deliberately narrow
 * surface: `get(collection, id)` (record or null) and `set(collection, id,
 * payload)`. Only get-by-ref + set are used so the same code runs against the
 * real Admin SDK and the test fake (which has no `tx.create`).
 *
 * Firestore may re-invoke `work` on contention, so `work` must do no I/O and
 * queue no external side effects; ids/timestamps it writes should be computed
 * BEFORE calling this so retries write identical data. All `get`s must come
 * before any `set`s (a Firestore requirement). Writes are normalised and
 * stamped exactly like `setRecord`, and RTDB mirroring fires once, after a
 * successful commit — buffered mirrors are reset on every attempt.
 */
async function runTransaction(work) {
  if (!isFirebaseAdminReady) {
    throw new Error('Firebase Admin SDK is not initialized');
  }

  const pendingMirrors = [];
  const result = await db.runTransaction(async (tx) => {
    pendingMirrors.length = 0; // a retry must not replay the prior attempt's mirrors
    const api = {
      async get(collectionName, id) {
        if (!isValidDocId(id)) return null;
        const snap = await tx.get(db.collection(collectionName).doc(String(id)));
        return snap.exists ? { id: snap.id, ...normalizeStoredValue(snap.data()) } : null;
      },
      set(collectionName, id, payload) {
        if (!isValidDocId(id)) {
          const error = new Error('Invalid record id');
          error.statusCode = 400;
          throw error;
        }
        const recordId = String(id);
        const record = normalizeStoredValue({
          ...payload,
          id: recordId,
          updated_at: new Date().toISOString()
        });
        tx.set(db.collection(collectionName).doc(recordId), record);
        pendingMirrors.push([collectionName, recordId, record]);
        return record;
      }
    };
    return work(api);
  });

  pendingMirrors.forEach(([collectionName, id, record]) => {
    mirrorInBackground(collectionName, id, record);
  });
  return result;
}

module.exports = {
  syncRealtimeMirror,
  normalizeStoredValue,
  isValidDocId,
  isSafeFieldName,
  sanitizeFilters,
  normalizeListLimit,
  normalizeListOffset,
  MAX_LIST_LIMIT,
  isExistenceFilter,
  planPushdown,
  planOrderedPushdown,
  applyFilters,
  listRecords,
  getRecord,
  createRecord,
  setRecord,
  updateRecord,
  deleteRecord,
  findOne,
  countRecords,
  runTransaction
};
