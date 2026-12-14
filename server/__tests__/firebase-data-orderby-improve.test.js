/** @jest-environment node */

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const data = require('../services/firebase-data.service');

const originalCollection = firebase.db.collection;

/**
 * OrderBy-capable stand-in for the stock fake (which has `limit` but no
 * `orderBy`). It mimics the Firestore behaviours this slice relies on:
 * filtering, ordering (documents missing the order field are excluded, null
 * sorts smallest, ties keep insertion order) and limiting happen before the
 * snapshot is returned, and only the returned documents count as read.
 * With `failOrderedGet` every ordered get() throws FAILED_PRECONDITION,
 * modelling a missing composite index in prod.
 */
function installOrderByCapableCollection({ failOrderedGet = false } = {}) {
  const makeQuery = (collection, filters = [], order = null, limitN = null) => ({
    where(field, op, value) {
      return makeQuery(collection, [...filters, { field, op, value }], order, limitN);
    },
    orderBy(field, direction) {
      return makeQuery(collection, filters, { field, direction }, limitN);
    },
    limit(count) {
      return makeQuery(collection, filters, order, count);
    },
    count() {
      // Aggregation over the filtered set (order/limit do not constrain a
      // count), answered with 0 documents read like Firestore. Delegates to
      // the real applyFilters so the `!= null` existence semantics under
      // test are the service's own, not a reimplementation.
      return {
        get: async () => {
          const translated = filters.map((filter) => ({
            ...filter,
            field: (filter.field && filter.field.__documentId) ? 'id' : filter.field
          }));
          const docs = data.applyFilters(firebase.__all(collection), translated);
          firebase.__stats.queries += 1;
          return { data: () => ({ count: docs.length }) };
        }
      };
    },
    async get() {
      if (failOrderedGet && order) {
        const error = new Error('FAILED_PRECONDITION: index required');
        error.code = 9;
        throw error;
      }
      let docs = data.applyFilters(firebase.__all(collection), filters);
      if (order) {
        docs = docs.filter((doc) => doc[order.field] !== undefined);
        docs = [...docs].sort((left, right) => {
          const a = left[order.field] ?? null;
          const b = right[order.field] ?? null;
          if (a === b) return 0;
          if (a === null) return order.direction === 'desc' ? 1 : -1;
          if (b === null) return order.direction === 'desc' ? -1 : 1;
          if (a < b) return order.direction === 'desc' ? 1 : -1;
          return order.direction === 'desc' ? -1 : 1;
        });
      }
      if (limitN !== null) docs = docs.slice(0, limitN);
      firebase.__stats.queries += 1;
      firebase.__stats.documentsRead += docs.length;
      return {
        docs: docs.map((doc) => ({ id: doc.id, data: () => ({ ...doc }) })),
        size: docs.length,
        empty: docs.length === 0
      };
    }
  });
  firebase.db.collection = (name) => makeQuery(name);
}

function resetStats() {
  firebase.__stats.queries = 0;
  firebase.__stats.documentsRead = 0;
}

describe('firebase-data orderBy+limit pushdown (safe support)', () => {
  let warn;

  beforeEach(() => {
    firebase.__reset();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    firebase.db.collection = originalCollection;
    warn.mockRestore();
  });

  describe('planOrderedPushdown', () => {
    test('accepts a single object order with a positive integer limit and no filters', () => {
      expect(data.planOrderedPushdown([], [{ field: 'score', direction: 'desc' }], 2)).toEqual({
        pushable: [],
        orderBy: { field: 'score', direction: 'desc' },
        limit: 2
      });
    });

    test('accepts a string order entry, ascending spellings and string limits', () => {
      expect(data.planOrderedPushdown([], ['created_at'], '20').orderBy).toEqual({ field: 'created_at', direction: 'asc' });
      expect(data.planOrderedPushdown([], ['created_at'], 20).limit).toBe(20);
      expect(data.planOrderedPushdown([], [{ field: 'created_at', direction: 'ascending' }], 1).orderBy.direction).toBe('asc');
      expect(data.planOrderedPushdown([], [{ field: 'created_at' }], 1).orderBy.direction).toBe('asc');
    });

    test('accepts pushable equality filters (the activity_log / files-admin shapes)', () => {
      const plan = data.planOrderedPushdown(
        [{ field: 'role', value: 'student' }, { field: 'approved', value: true }],
        [{ field: 'created_at', direction: 'desc' }],
        10
      );
      expect(plan.pushable).toEqual([
        { field: 'role', op: '==', value: 'student' },
        { field: 'approved', op: '==', value: true }
      ]);
      expect(plan.limit).toBe(10);
    });

    test('rejects multi-field, empty and non-array orders', () => {
      const multi = [{ field: 'a', direction: 'asc' }, { field: 'b', direction: 'desc' }];
      expect(data.planOrderedPushdown([], multi, 5)).toBeNull();
      expect(data.planOrderedPushdown([], [], 5)).toBeNull();
      expect(data.planOrderedPushdown([], 'created_at', 5)).toBeNull();
      expect(data.planOrderedPushdown([], [null], 5)).toBeNull();
    });

    test('rejects direction spellings the in-memory comparator would read differently', () => {
      // applyOrdering treats anything !== 'desc' as ascending, so 'DESC' or
      // 'descending' must stay on the in-memory path, not be pushed as desc.
      for (const direction of ['DESC', 'descending', 'sideways', 1]) {
        expect(data.planOrderedPushdown([], [{ field: 'score', direction }], 5)).toBeNull();
      }
    });

    test('rejects id, __name__ and dotted order fields', () => {
      for (const field of ['id', '__name__', 'meta.created_at', '']) {
        expect(data.planOrderedPushdown([], [{ field, direction: 'desc' }], 5)).toBeNull();
      }
    });

    test('rejects missing and non-positive-integer limits (preserving legacy slice semantics)', () => {
      const order = [{ field: 'score', direction: 'desc' }];
      expect(data.planOrderedPushdown([], order, null)).toBeNull();
      expect(data.planOrderedPushdown([], order, undefined)).toBeNull();
      for (const limit of [0, -1, 2.5, 'many', NaN]) {
        expect(data.planOrderedPushdown([], order, limit)).toBeNull();
      }
    });

    test('rejects filters Firestore cannot evaluate identically before the limit', () => {
      const order = [{ field: 'created_at', direction: 'desc' }];
      const rejected = [
        [{ field: 'name', op: 'contains', value: 'x' }],
        [{ field: 'created_at', op: '>=', value: '2025-01-01' }],
        [{ field: 'status', op: '!=', value: 'late' }],
        // Existence filters scope countRecords totals, not ordered lists:
        // routes never pass them to listRecords, so the plan stays ==-only.
        [{ field: 'created_at', op: '!=', value: null }],
        [{ field: 'status', op: 'in', value: ['open'] }],
        [{ field: 'tags', op: 'array-contains', value: 'x' }],
        [{ field: 'id', value: 'U1' }],
        [{ field: 'id', op: 'in', value: ['U1', 'U2'] }],
        [{ field: 'id', value: 'a/b' }]
      ];
      for (const filters of rejected) {
        expect(data.planOrderedPushdown(filters, order, 5)).toBeNull();
      }
    });
  });

  describe('existence filter (!= null) for pushed totals', () => {
    const stamped = { created_at: '2025-01-01T00:00:00.000Z' };

    test('isExistenceFilter accepts only != null on a safe non-id field', () => {
      expect(data.isExistenceFilter({ field: 'created_at', op: '!=', value: null })).toBe(true);
      expect(data.isExistenceFilter({ field: 'created_at', op: '!=', value: 'x' })).toBe(false);
      expect(data.isExistenceFilter({ field: 'id', op: '!=', value: null })).toBe(false);
      expect(data.isExistenceFilter({ field: 'meta.created_at', op: '!=', value: null })).toBe(false);
      expect(data.isExistenceFilter({ field: 'created_at', op: '==', value: null })).toBe(false);
      expect(data.isExistenceFilter(null)).toBe(false);
    });

    test('planPushdown pushes the existence form but no other != form', () => {
      expect(data.planPushdown([{ field: 'created_at', op: '!=', value: null }]))
        .toEqual([{ field: 'created_at', op: '!=', value: null }]);
      expect(data.planPushdown([
        { field: 'status', op: '!=', value: 'late' },
        { field: 'id', op: '!=', value: null },
        { field: 'created_at', op: '!=', value: undefined }
      ])).toEqual([]);
    });

    test('applyFilters excludes missing and explicit-null, keeps present values', () => {
      const records = [
        { id: 'stamped', ...stamped },
        { id: 'empty-string', created_at: '' },
        { id: 'missing' },
        { id: 'explicit-null', created_at: null },
        { id: 'undefined', created_at: undefined }
      ];
      const kept = data.applyFilters(records, [{ field: 'created_at', op: '!=', value: null }]);
      expect(kept.map((row) => row.id)).toEqual(['stamped', 'empty-string']);
      // Non-null != keeps its legacy meaning (missing counts as "not equal").
      const notLate = data.applyFilters(
        [{ id: 'a', status: 'open' }, { id: 'b' }],
        [{ field: 'status', op: '!=', value: 'late' }]
      );
      expect(notLate.map((row) => row.id)).toEqual(['a', 'b']);
    });

    test('countRecords aggregation counts only field-present rows (0 docs read)', async () => {
      installOrderByCapableCollection();
      firebase.__seed('legacy_items', 'l1', { kind: 'q', ...stamped });
      firebase.__seed('legacy_items', 'l2', { kind: 'q' });
      firebase.__seed('legacy_items', 'l3', { kind: 'q', created_at: null });
      firebase.__seed('legacy_items', 'l4', { kind: 'other', created_at: '2025-02-01T00:00:00.000Z' });

      const total = await data.countRecords('legacy_items', {
        filters: [
          { field: 'kind', value: 'q' },
          { field: 'created_at', op: '!=', value: null }
        ]
      });
      expect(total).toBe(1); // only l1: l2/l3 are unreachable by orderBy(created_at)
      expect(firebase.__stats.documentsRead).toBe(0); // aggregation, not a scan
    });

    test('stock-fake fallback: count is stamped-only while the list still returns legacy rows', async () => {
      // Documented divergence: without orderBy support the list scan returns
      // missing-field rows (sorted last on desc); the existence-scoped count
      // intentionally does not include them, matching the pushed fetch.
      firebase.__seed('legacy_items', 'l1', stamped);
      firebase.__seed('legacy_items', 'l2', { created_at: '2025-02-01T00:00:00.000Z' });
      firebase.__seed('legacy_items', 'l3', {});
      firebase.__seed('legacy_items', 'l4', { created_at: null });

      const total = await data.countRecords('legacy_items', {
        filters: [{ field: 'created_at', op: '!=', value: null }]
      });
      expect(total).toBe(2);

      const rows = await data.listRecords('legacy_items', {
        orderBy: [{ field: 'created_at', direction: 'desc' }]
      });
      expect(rows.map((row) => row.id)).toEqual(['l2', 'l1', 'l3', 'l4']);
    });
  });

  describe('stock fake degradation (no orderBy on the fake query)', () => {
    // The fake has limit() but no orderBy(), so buildFirestoreQuery throws,
    // listFromFirestoreOrdered falls back, and listRecords must produce
    // exactly the pre-pushdown scan+sort+slice results (applyOrdering at
    // firebase-data.service.js:116-137 semantics).

    test('numeric desc limit slices AFTER sorting, not insertion order', async () => {
      firebase.__seed('slice_items', 's1', { score: 1 });
      firebase.__seed('slice_items', 's2', { score: 2 });
      firebase.__seed('slice_items', 's3', { score: 100 });
      firebase.__seed('slice_items', 's4', { score: 50 });

      const rows = await data.listRecords('slice_items', {
        orderBy: [{ field: 'score', direction: 'desc' }],
        limit: 2
      });
      expect(rows.map((row) => row.id)).toEqual(['s3', 's4']);
    });

    test('numeric asc and ISO created_at desc limits match in-memory ordering', async () => {
      firebase.__seed('dated_items', 'd1', { created_at: '2025-01-01T00:00:00.000Z' });
      firebase.__seed('dated_items', 'd2', { created_at: '2025-03-01T00:00:00.000Z' });
      firebase.__seed('dated_items', 'd3', { created_at: '2025-02-01T00:00:00.000Z' });

      const desc = await data.listRecords('dated_items', {
        orderBy: [{ field: 'created_at', direction: 'desc' }],
        limit: 2
      });
      expect(desc.map((row) => row.id)).toEqual(['d2', 'd3']);

      const asc = await data.listRecords('dated_items', {
        orderBy: [{ field: 'created_at', direction: 'asc' }],
        limit: 1
      });
      expect(asc.map((row) => row.id)).toEqual(['d1']);
    });

    test('equality filters still push down in the fallback, so only matches are read', async () => {
      firebase.__seed('grades', 'g1', { student_id: 'S1', score: 5 });
      firebase.__seed('grades', 'g2', { student_id: 'S2', score: 99 });
      firebase.__seed('grades', 'g3', { student_id: 'S1', score: 9 });
      firebase.__seed('grades', 'g4', { student_id: 'S1', score: 7 });

      const rows = await data.listRecords('grades', {
        filters: [{ field: 'student_id', value: 'S1' }],
        orderBy: [{ field: 'score', direction: 'desc' }],
        limit: 2
      });
      expect(rows.map((row) => row.id)).toEqual(['g3', 'g4']);
      // Ordered pushdown degraded (fake has no orderBy), but the where
      // pushdown still applies: 3 matching docs read, not the whole 4.
      expect(firebase.__stats.documentsRead).toBe(3);
    });

    test('null/missing order values keep applyOrdering placement on the fallback path', async () => {
      firebase.__seed('nullable_items', 'n1', {});
      firebase.__seed('nullable_items', 'n2', { score: 5 });
      firebase.__seed('nullable_items', 'n3', { score: 9 });
      firebase.__seed('nullable_items', 'n4', { score: null });

      const asc = await data.listRecords('nullable_items', {
        orderBy: [{ field: 'score', direction: 'asc' }],
        limit: 2
      });
      expect(asc.map((row) => row.id)).toEqual(['n1', 'n4']);

      const desc = await data.listRecords('nullable_items', {
        orderBy: [{ field: 'score', direction: 'desc' }],
        limit: 2
      });
      expect(desc.map((row) => row.id)).toEqual(['n3', 'n2']);
    });

    test('string ordering stays case-insensitive on the fallback path', async () => {
      firebase.__seed('case_items', 'c1', { name: 'Cherry' });
      firebase.__seed('case_items', 'c2', { name: 'banana' });
      firebase.__seed('case_items', 'c3', { name: 'Apple' });

      const rows = await data.listRecords('case_items', {
        orderBy: [{ field: 'name', direction: 'asc' }],
        limit: 3
      });
      expect(rows.map((row) => row.id)).toEqual(['c3', 'c2', 'c1']);
    });

    test('a non-pushable filter is applied before the limit slice, not after', async () => {
      firebase.__seed('named_items', 'x1', { name: 'plain', score: 100 });
      firebase.__seed('named_items', 'x2', { name: 'x-special', score: 1 });

      const rows = await data.listRecords('named_items', {
        filters: [{ field: 'name', op: 'contains', value: 'x-' }],
        orderBy: [{ field: 'score', direction: 'desc' }],
        limit: 1
      });
      expect(rows.map((row) => row.id)).toEqual(['x2']);
    });

    test('limit 0 keeps the legacy empty result', async () => {
      firebase.__seed('zero_items', 'z1', { score: 1 });
      const rows = await data.listRecords('zero_items', {
        orderBy: [{ field: 'score', direction: 'desc' }],
        limit: 0
      });
      expect(rows).toEqual([]);
    });
  });

  describe('pushdown with an orderBy-capable backend', () => {
    test('pushes orderBy+limit with no filters (activity_log shape) and reads only the limit', async () => {
      installOrderByCapableCollection();
      firebase.__seed('activity_log', 'a1', { created_at: '2025-01-01T00:00:00.000Z' });
      firebase.__seed('activity_log', 'a2', { created_at: '2025-03-01T00:00:00.000Z' });
      firebase.__seed('activity_log', 'a3', { created_at: '2025-02-01T00:00:00.000Z' });
      firebase.__seed('activity_log', 'a4', { created_at: '2025-04-01T00:00:00.000Z' });

      const rows = await data.listRecords('activity_log', {
        orderBy: [{ field: 'created_at', direction: 'desc' }],
        limit: 2
      });
      expect(rows.map((row) => row.id)).toEqual(['a4', 'a2']);
      expect(firebase.__stats.documentsRead).toBe(2); // was 4 with the scan
    });

    test('analytics overview caller shape (created_at desc, limit 20, no filters) pushes down', async () => {
      // Verbatim options from server/routes/analytics.routes.js GET /overview.
      // Array form is required: normalizeSingleOrderBy rejects a bare object.
      const callerOptions = {
        orderBy: [{ field: 'created_at', direction: 'desc' }],
        limit: 20
      };
      expect(data.planOrderedPushdown([], callerOptions.orderBy, callerOptions.limit)).toEqual({
        pushable: [],
        orderBy: { field: 'created_at', direction: 'desc' },
        limit: 20
      });

      installOrderByCapableCollection();
      for (let i = 1; i <= 25; i += 1) {
        firebase.__seed('activity_log', `a${i}`, {
          created_at: `2025-01-${String(i).padStart(2, '0')}T00:00:00.000Z`
        });
      }

      const rows = await data.listRecords('activity_log', callerOptions);
      expect(rows).toHaveLength(20);
      expect(rows[0].id).toBe('a25');
      expect(rows[19].id).toBe('a6');
      expect(firebase.__stats.documentsRead).toBe(20); // not 25: server-side limit
      expect(firebase.__stats.queries).toBe(1);
    });

    test('pushes equality filter + orderBy + limit and reads only the limit', async () => {
      installOrderByCapableCollection();
      firebase.__seed('files', 'f1', { approved: true, created_at: '2025-01-01T00:00:00.000Z' });
      firebase.__seed('files', 'f2', { approved: false, created_at: '2025-04-01T00:00:00.000Z' });
      firebase.__seed('files', 'f3', { approved: true, created_at: '2025-03-01T00:00:00.000Z' });
      firebase.__seed('files', 'f4', { approved: true, created_at: '2025-02-01T00:00:00.000Z' });

      const rows = await data.listRecords('files', {
        filters: [{ field: 'approved', value: true }],
        orderBy: [{ field: 'created_at', direction: 'desc' }],
        limit: 1
      });
      expect(rows.map((row) => row.id)).toEqual(['f3']);
      expect(firebase.__stats.documentsRead).toBe(1);
    });

    test('pushdown and stock-fake fallback return identical results for the same query', async () => {
      const options = {
        filters: [{ field: 'student_id', value: 'S1' }],
        orderBy: [{ field: 'score', direction: 'desc' }],
        limit: 2
      };
      firebase.__seed('equiv_items', 'e1', { student_id: 'S1', score: 5 });
      firebase.__seed('equiv_items', 'e2', { student_id: 'S2', score: 99 });
      firebase.__seed('equiv_items', 'e3', { student_id: 'S1', score: 9 });
      firebase.__seed('equiv_items', 'e4', { student_id: 'S1', score: 7 });

      installOrderByCapableCollection();
      const pushed = await data.listRecords('equiv_items', options);
      expect(pushed.map((row) => row.id)).toEqual(['e3', 'e4']);
      expect(firebase.__stats.documentsRead).toBe(2);

      firebase.db.collection = originalCollection;
      resetStats();
      const fallenBack = await data.listRecords('equiv_items', options);
      expect(fallenBack.map((row) => row.id)).toEqual(['e3', 'e4']);
      expect(fallenBack).toEqual(pushed);
      expect(firebase.__stats.documentsRead).toBe(3); // all S1 matches, then sliced in memory
    });

    test('does not push multi-field orders: full filtered set is read, then sorted in memory', async () => {
      installOrderByCapableCollection();
      firebase.__seed('multi_items', 'm1', { a: 1, b: 2 });
      firebase.__seed('multi_items', 'm2', { a: 1, b: 1 });
      firebase.__seed('multi_items', 'm3', { a: 0, b: 9 });

      const rows = await data.listRecords('multi_items', {
        orderBy: [{ field: 'a', direction: 'asc' }, { field: 'b', direction: 'desc' }],
        limit: 2
      });
      expect(rows.map((row) => row.id)).toEqual(['m3', 'm1']);
      expect(firebase.__stats.documentsRead).toBe(3);
    });

    test('does not push without a limit: full sorted set is read', async () => {
      installOrderByCapableCollection();
      firebase.__seed('unlimited_items', 'u1', { score: 1 });
      firebase.__seed('unlimited_items', 'u2', { score: 3 });
      firebase.__seed('unlimited_items', 'u3', { score: 2 });

      const rows = await data.listRecords('unlimited_items', {
        orderBy: [{ field: 'score', direction: 'desc' }]
      });
      expect(rows.map((row) => row.id)).toEqual(['u2', 'u3', 'u1']);
      expect(firebase.__stats.documentsRead).toBe(3);
    });

    test('does not push with a non-pushable filter even when the backend supports orderBy', async () => {
      installOrderByCapableCollection();
      firebase.__seed('guard_items', 'g1', { name: 'plain', score: 100 });
      firebase.__seed('guard_items', 'g2', { name: 'x-special', score: 1 });
      firebase.__seed('guard_items', 'g3', { name: 'other', score: 50 });

      const rows = await data.listRecords('guard_items', {
        filters: [{ field: 'name', op: 'contains', value: 'x-' }],
        orderBy: [{ field: 'score', direction: 'desc' }],
        limit: 1
      });
      // A server-side limit before the contains filter would return [] here.
      expect(rows.map((row) => row.id)).toEqual(['g2']);
      expect(firebase.__stats.documentsRead).toBe(3);
    });

    test('does not push with an `in` filter: matches are read, then sorted and sliced', async () => {
      installOrderByCapableCollection();
      firebase.__seed('in_items', 'i1', { status: 'open', score: 5 });
      firebase.__seed('in_items', 'i2', { status: 'closed', score: 99 });
      firebase.__seed('in_items', 'i3', { status: 'open', score: 9 });
      firebase.__seed('in_items', 'i4', { status: 'open', score: 7 });

      const rows = await data.listRecords('in_items', {
        filters: [{ field: 'status', op: 'in', value: ['open'] }],
        orderBy: [{ field: 'score', direction: 'desc' }],
        limit: 1
      });
      expect(rows.map((row) => row.id)).toEqual(['i3']);
      expect(firebase.__stats.documentsRead).toBe(3);
    });

    test('findOne with a single order pushes down to a single document read', async () => {
      installOrderByCapableCollection();
      firebase.__seed('probe_items', 'p1', { score: 1 });
      firebase.__seed('probe_items', 'p2', { score: 8 });

      const row = await data.findOne('probe_items', {
        orderBy: [{ field: 'score', direction: 'desc' }]
      });
      expect(row.id).toBe('p2');
      expect(firebase.__stats.documentsRead).toBe(1);
    });

    test('a no-match ordered pushdown reads nothing and does not rescan', async () => {
      installOrderByCapableCollection();
      firebase.__seed('empty_items', 'e1', { approved: false, created_at: '2025-01-01T00:00:00.000Z' });

      const rows = await data.listRecords('empty_items', {
        filters: [{ field: 'approved', value: true }],
        orderBy: [{ field: 'created_at', direction: 'desc' }],
        limit: 5
      });
      expect(rows).toEqual([]);
      expect(firebase.__stats.documentsRead).toBe(0);
      expect(firebase.__stats.queries).toBe(1);
    });
  });

  describe('missing-index fallback', () => {
    test('FAILED_PRECONDITION falls back to scan+sort+slice and warns only once per query shape', async () => {
      installOrderByCapableCollection({ failOrderedGet: true });
      firebase.__seed('flaky_items', 'f1', { status: 'active', score: 5 });
      firebase.__seed('flaky_items', 'f2', { status: 'inactive', score: 99 });
      firebase.__seed('flaky_items', 'f3', { status: 'active', score: 9 });
      firebase.__seed('flaky_items', 'f4', { status: 'active', score: 7 });

      const options = {
        filters: [{ field: 'status', value: 'active' }],
        orderBy: [{ field: 'score', direction: 'desc' }],
        limit: 2
      };

      const first = await data.listRecords('flaky_items', options);
      const second = await data.listRecords('flaky_items', options);

      expect(first.map((row) => row.id)).toEqual(['f3', 'f4']);
      expect(second.map((row) => row.id)).toEqual(['f3', 'f4']);

      const orderedWarnings = warn.mock.calls.filter(([message]) =>
        String(message).includes('ordered query pushdown failed'));
      expect(orderedWarnings).toHaveLength(1);
      expect(orderedWarnings[0][0]).toContain('flaky_items');
    });
  });

  describe('unready Firebase contract', () => {
    test('ready=false returns [] without touching the database', async () => {
      let pending;
      jest.isolateModules(() => {
        jest.doMock('../database/firebase', () => {
          const fake = require('../test-utils/fake-firebase').createFirebaseMock();
          return {
            ...fake,
            isFirebaseAdminReady: false,
            db: {
              collection: jest.fn(() => { throw new Error('must not be called'); })
            }
          };
        });
        const isolated = require('../services/firebase-data.service');
        pending = isolated.listRecords('activity_log', {
          orderBy: [{ field: 'created_at', direction: 'desc' }],
          limit: 20
        });
      });
      await expect(pending).resolves.toEqual([]);
      jest.dontMock('../database/firebase');
    });
  });
});
