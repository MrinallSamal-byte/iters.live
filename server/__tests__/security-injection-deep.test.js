/** @jest-environment node */

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const fs = require('fs');
const path = require('path');

const firebase = require('../database/firebase');
const data = require('../services/firebase-data.service');
const sqlDb = require('../database/db-hybrid');

afterAll(async () => {
  await sqlDb.closePool().catch(() => {});
});

function expectObjectPrototypeClean() {
  expect({}.polluted).toBeUndefined();
  expect({}.pollutedNested).toBeUndefined();
  expect(Object.prototype.polluted).toBeUndefined();
  expect(Object.prototype.pollutedNested).toBeUndefined();
}

describe('security injection deep pass: firebase-data.service guards', () => {
  beforeEach(() => {
    firebase.__reset();
    delete Object.prototype.polluted;
    delete Object.prototype.pollutedNested;
  });

  describe('field-name validation', () => {
    test.each([
      'student_id',
      'created_at',
      'userId',
      'paymentDate',
      'a',
      'A1_2',
      'id'
    ])('accepts plain identifier %p', (field) => {
      expect(data.isSafeFieldName(field)).toBe(true);
    });

    test.each([
      '',
      'a.b',
      'meta.created_at',
      '__name__',
      '__proto__',
      'constructor',
      'prototype',
      'a b',
      'a/b',
      'a-b',
      'x;DROP TABLE users',
      "x' OR '1'='1",
      'field$name',
      123,
      null,
      undefined,
      {},
      []
    ])('rejects unsafe field %p', (field) => {
      expect(data.isSafeFieldName(field)).toBe(false);
    });

    test('planPushdown never pushes dotted, __name__ or prototype-touching fields', () => {
      for (const field of ['a.b', '__name__', '__proto__', 'constructor', 'prototype', 'a b']) {
        expect(data.planPushdown([{ field, value: 'x' }])).toEqual([]);
      }
    });

    test('planPushdown still pushes a validated equality filter', () => {
      expect(data.planPushdown([{ field: 'student_id', value: 'S1' }]))
        .toEqual([{ field: 'student_id', op: '==', value: 'S1' }]);
    });

    test('planOrderedPushdown rejects unsafe order fields', () => {
      for (const field of ['__proto__', 'constructor', 'a.b', '__name__', 'a b', 'id']) {
        expect(data.planOrderedPushdown([], [{ field, direction: 'desc' }], 5)).toBeNull();
      }
    });
  });

  describe('operator validation (pushdown allowlist, in-memory otherwise)', () => {
    test('only ==, bounded in and scalar array-contains are pushed down', () => {
      expect(data.planPushdown([
        { field: 'role', value: 'student' },
        { field: 'status', op: 'in', value: ['present', 'late'] },
        { field: 'tags', op: 'array-contains', value: 'x' }
      ])).toHaveLength(3);
    });

    test.each(['!=', '>=', '<=', '>', '<', 'contains', 'nin', 'array-contains-any', '$where', '==='])(
      'operator %p is never pushed to Firestore',
      (op) => {
        const value = op.includes('contains') || op === 'contains' ? 'x' : op === 'nin' || op === '===' ? ['x'] : 'x';
        expect(data.planPushdown([{ field: 'role', op, value }])).toEqual([]);
      }
    );

    test('object and undefined filter values are never pushed', () => {
      expect(data.planPushdown([{ field: 'role', value: { $ne: null } }])).toEqual([]);
      expect(data.planPushdown([{ field: 'role', value: undefined }])).toEqual([]);
      expect(data.planPushdown([{ field: 'tags', op: 'array-contains', value: ['x'] }])).toEqual([]);
      expect(data.planPushdown([{ field: 'status', op: 'in', value: [{ x: 1 }] }])).toEqual([]);
    });

    test('in-lists above the Firestore bound are never pushed', () => {
      const tooMany = Array.from({ length: 31 }, (_, i) => `v${i}`);
      expect(data.planPushdown([{ field: 'status', op: 'in', value: tooMany }])).toEqual([]);
    });

    test('applyFilters fails closed on unknown operators instead of ignoring the filter', () => {
      const records = [{ role: 'student' }, { role: 'admin' }];
      expect(data.applyFilters(records, [{ field: 'role', op: '$where', value: 'x' }])).toEqual([]);
      expect(data.applyFilters(records, [{ field: 'role', op: 'nin', value: ['student'] }])).toEqual([]);
      expect(data.applyFilters(records, [{ field: 'role', op: 42, value: 'student' }])).toEqual([]);
    });

    test('applyFilters fails closed on unsafe fields', () => {
      const records = [{ 'a.b': 'x', constructor: 'x', role: 'student' }];
      expect(data.applyFilters(records, [{ field: 'a.b', value: 'x' }])).toEqual([]);
      expect(data.applyFilters(records, [{ field: '__proto__', value: 'x' }])).toEqual([]);
      expect(data.applyFilters(records, [{ field: 'constructor', value: 'x' }])).toEqual([]);
      expect(data.applyFilters(records, [{ field: '__name__', value: 'x' }])).toEqual([]);
    });

    test('legitimate in-memory operators keep working', () => {
      const records = [
        { name: 'Alpha', status: 'late', created_at: '2025-01-02' },
        { name: 'Beta', status: 'open', created_at: '2025-01-01' }
      ];
      expect(data.applyFilters(records, [{ field: 'name', op: 'contains', value: 'alp' }]).map((r) => r.name)).toEqual(['Alpha']);
      expect(data.applyFilters(records, [{ field: 'status', op: '!=', value: 'late' }]).map((r) => r.name)).toEqual(['Beta']);
      expect(data.applyFilters(records, [{ field: 'created_at', op: '>=', value: '2025-01-02' }]).map((r) => r.name)).toEqual(['Alpha']);
    });

    test('a filter object carrying __proto__/constructor own keys is rejected, prototype stays clean', () => {
      const polluted = JSON.parse('{"field":"role","value":"student","__proto__":{"polluted":1}}');
      const sanitized = data.sanitizeFilters([polluted]);
      expect(sanitized.invalid).toBe(true);
      expect(data.planPushdown([polluted])).toEqual([]);
      expect(data.applyFilters([{ role: 'student' }], [polluted])).toEqual([]);
      expectObjectPrototypeClean();
    });

    test('non-array filters fail closed, null/undefined filters mean no filtering', () => {
      expect(data.sanitizeFilters('role=student')).toMatchObject({ invalid: true, filters: [] });
      expect(data.sanitizeFilters(null)).toMatchObject({ invalid: false, filters: [] });
      expect(data.sanitizeFilters(undefined)).toMatchObject({ invalid: false, filters: [] });
    });
  });

  describe('listRecords integration: smuggled filters never widen or reach Firestore', () => {
    beforeEach(() => {
      firebase.__seed('attendance', 'a1', { student_id: 'S1', status: 'present' });
      firebase.__seed('attendance', 'a2', { student_id: 'S2', status: 'absent' });
    });

    test.each([
      [{ field: 'student_id', op: '$where', value: 'S1' }],
      [{ field: 'student_id', op: 'nin', value: ['S2'] }],
      [{ field: 'meta.student_id', value: 'S1' }],
      [{ field: '__name__', value: 'a1' }],
      [{ field: '__proto__', value: 'x' }],
      [JSON.parse('{"field":"student_id","value":"S1","__proto__":{"polluted":1}}')]
    ])('returns [] without reading for smuggled filter %j', async (filters) => {
      const rows = await data.listRecords('attendance', { filters });
      expect(rows).toEqual([]);
      expect(firebase.__stats.documentsRead).toBe(0);
      expectObjectPrototypeClean();
    });

    test('a valid equality filter still returns only matches', async () => {
      const rows = await data.listRecords('attendance', {
        filters: [{ field: 'student_id', value: 'S1' }]
      });
      expect(rows.map((r) => r.id)).toEqual(['a1']);
    });

    test('a valid != filter is applied in memory and does not widen to everything', async () => {
      const rows = await data.listRecords('attendance', {
        filters: [{ field: 'status', op: '!=', value: 'present' }]
      });
      expect(rows.map((r) => r.id)).toEqual(['a2']);
    });

    test('countRecords returns 0 for an invalid filter and still counts valid ones', async () => {
      firebase.__seed('users', 'u1', { name: 'Alpha' });
      expect(await data.countRecords('users', { filters: [{ field: 'name', op: 'bogus', value: 'alp' }] })).toBe(0);
      expect(await data.countRecords('users', { filters: [{ field: 'name', op: 'contains', value: 'alp' }] })).toBe(1);
    });

    test('an unsafe orderBy field is dropped, not crashed on and records still return', async () => {
      const rows = await data.listRecords('attendance', {
        orderBy: [{ field: '__proto__', direction: 'desc' }]
      });
      expect(rows.map((r) => r.id).sort()).toEqual(['a1', 'a2']);
      expectObjectPrototypeClean();
    });

    test('findOne with a smuggled filter returns null', async () => {
      await expect(data.findOne('attendance', {
        filters: [{ field: 'student_id', op: 'evil', value: 'S1' }]
      })).resolves.toBeNull();
    });
  });

  describe('limit/offset clamping', () => {
    beforeEach(() => {
      for (let i = 1; i <= 5; i += 1) {
        firebase.__seed('items', `i${i}`, { score: i });
      }
    });

    test('normalizeListLimit clamps negatives, NaN and huge values', () => {
      expect(data.normalizeListLimit(undefined)).toBeNull();
      expect(data.normalizeListLimit(null)).toBeNull();
      expect(data.normalizeListLimit(-1)).toBe(0);
      expect(data.normalizeListLimit(-999)).toBe(0);
      expect(data.normalizeListLimit('many')).toBe(0);
      expect(data.normalizeListLimit(NaN)).toBe(0);
      expect(data.normalizeListLimit(0)).toBe(0);
      expect(data.normalizeListLimit(3.9)).toBe(3);
      expect(data.normalizeListLimit('20')).toBe(20);
      expect(data.normalizeListLimit(999999999)).toBe(data.MAX_LIST_LIMIT);
      expect(data.normalizeListLimit(Infinity)).toBe(data.MAX_LIST_LIMIT);
    });

    test('normalizeListOffset clamps negatives and invalid values to 0', () => {
      expect(data.normalizeListOffset(undefined)).toBe(0);
      expect(data.normalizeListOffset(null)).toBe(0);
      expect(data.normalizeListOffset(-3)).toBe(0);
      expect(data.normalizeListOffset('x')).toBe(0);
      expect(data.normalizeListOffset(2.9)).toBe(2);
      expect(data.normalizeListOffset(999999999)).toBe(5000);
    });

    test.each([-1, -999, 'many', NaN])('listRecords limit %p returns [] (never slice-from-end)', async (limit) => {
      await expect(data.listRecords('items', { limit })).resolves.toEqual([]);
    });

    test('listRecords limit 0 returns [] and fractional limits floor like slice did', async () => {
      await expect(data.listRecords('items', { limit: 0 })).resolves.toEqual([]);
      expect(await data.listRecords('items', { limit: 2.5 })).toHaveLength(2);
    });

    test('a huge explicit limit is clamped but still returns the (small) collection', async () => {
      expect(await data.listRecords('items', { limit: 999999999 })).toHaveLength(5);
      expect(await data.listRecords('items', { limit: Infinity })).toHaveLength(5);
    });

    test('an omitted limit still returns the full collection (internal callers)', async () => {
      expect(await data.listRecords('items')).toHaveLength(5);
      expect(await data.listRecords('items', { limit: null })).toHaveLength(5);
    });

    test('offset is clamped and applied after ordering', async () => {
      const options = { orderBy: [{ field: 'score', direction: 'asc' }] };
      expect((await data.listRecords('items', { ...options, offset: 2, limit: 2 })).map((r) => r.score)).toEqual([3, 4]);
      expect((await data.listRecords('items', { ...options, offset: -3, limit: 2 })).map((r) => r.score)).toEqual([1, 2]);
      expect((await data.listRecords('items', { ...options, offset: 'junk', limit: 1 })).map((r) => r.score)).toEqual([1]);
      await expect(data.listRecords('items', { ...options, offset: 999999 })).resolves.toEqual([]);
    });

    test('planOrderedPushdown clamps a huge limit and still rejects non-integers', () => {
      expect(data.planOrderedPushdown([], [{ field: 'score', direction: 'desc' }], 999999999).limit)
        .toBe(data.MAX_LIST_LIMIT);
      expect(data.planOrderedPushdown([], [{ field: 'score', direction: 'desc' }], 2.5)).toBeNull();
      expect(data.planOrderedPushdown([], [{ field: 'score', direction: 'desc' }], 'many')).toBeNull();
    });
  });

  describe('prototype pollution on write/merge paths', () => {
    test('normalizeStoredValue strips dangerous keys at any depth and preserves legit data', () => {
      const dirty = JSON.parse('{"name":"Asha","__proto__":{"polluted":1},"nested":{"__proto__":{"pollutedNested":1},"constructor":{"prototype":{"polluted":1}},"ok":2},"arr":[{"__proto__":{"polluted":1},"v":3}]}');
      const clean = data.normalizeStoredValue(dirty);
      expect(clean.name).toBe('Asha');
      expect(clean.nested).toEqual({ ok: 2 });
      expect(clean.arr).toEqual([{ v: 3 }]);
      expect(Object.prototype.hasOwnProperty.call(clean, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(clean, 'constructor')).toBe(false);
      expectObjectPrototypeClean();
    });

    test('createRecord with a polluted JSON payload stores no prototype keys', async () => {
      const payload = JSON.parse('{"name":"Asha","__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}}}');
      const record = await data.createRecord('users', payload, { id: 'U1' });
      expect(record.name).toBe('Asha');
      const stored = firebase.__read('users', 'U1');
      expect(stored.name).toBe('Asha');
      expect(Object.prototype.hasOwnProperty.call(stored, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(stored, 'constructor')).toBe(false);
      expectObjectPrototypeClean();
    });

    test('updateRecord merge with polluted keys cannot pollute Object.prototype', async () => {
      await data.createRecord('users', { name: 'Asha', keep: true }, { id: 'U1' });
      const payload = JSON.parse('{"name":"Asha K","__proto__":{"polluted":"yes"},"nested":{"__proto__":{"pollutedNested":"yes"},"ok":2}}');
      await data.updateRecord('users', 'U1', payload);
      const stored = firebase.__read('users', 'U1');
      expect(stored.name).toBe('Asha K');
      expect(stored.keep).toBe(true);
      expect(stored.nested).toEqual({ ok: 2 });
      expect(Object.prototype.hasOwnProperty.call(stored, '__proto__')).toBe(false);
      expectObjectPrototypeClean();
    });

    test('setRecord without merge strips polluted keys too', async () => {
      const payload = JSON.parse('{"__proto__":{"polluted":"yes"},"name":"Neo"}');
      const record = await data.setRecord('users', 'U9', payload);
      expect(record.name).toBe('Neo');
      expect(Object.prototype.hasOwnProperty.call(firebase.__read('users', 'U9'), '__proto__')).toBe(false);
      expectObjectPrototypeClean();
    });
  });

  describe('SQL layer (db-hybrid owned wrapper)', () => {
    test('rejects non-string SQL and non-array params before touching a driver', async () => {
      await expect(sqlDb.query('', [])).rejects.toMatchObject({ statusCode: 400 });
      await expect(sqlDb.query('   ', [])).rejects.toMatchObject({ statusCode: 400 });
      await expect(sqlDb.query(123, [])).rejects.toMatchObject({ statusCode: 400 });
      await expect(sqlDb.query(null, [])).rejects.toMatchObject({ statusCode: 400 });
      await expect(sqlDb.query('SELECT $1', 'not-an-array')).rejects.toMatchObject({ statusCode: 400 });
      await expect(sqlDb.query('SELECT $1', null)).rejects.toMatchObject({ statusCode: 400 });
      await expect(sqlDb.query('SELECT \0', [])).rejects.toMatchObject({ statusCode: 400 });
    });

    test('query values are bound as params, never stringified into SQL or logs', () => {
      const source = fs.readFileSync(path.join(__dirname, '../database/db-hybrid.js'), 'utf8');
      expect(source).toContain('pool.query(sqlString, params)');
      expect(source).toContain('sql.query(sqlString, params)');
      expect(source).not.toContain('JSON.stringify(params)');
      expect(source).not.toMatch(/sql\.query\(`[^`]*\$\{/);
    });
  });
});
