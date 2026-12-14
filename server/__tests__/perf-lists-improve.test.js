/** @jest-environment node */

/**
 * Perf slice: list endpoints that used to fetch a whole collection and then
 * slice/filter it in memory. Each test seeds N documents, captures the fake
 * Firestore `documentsRead` counter around one request, and asserts the
 * response (shape, order, totals) is byte-for-byte what the old scan produced
 * while the read count drops to the pushed-down set.
 *
 * MEASURE lines in the output are the before/after evidence for
 * /tmp/opencode/iters-live/perf-lists.md.
 */

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const forumRouter = require('../routes/forum.routes');
const fileRouter = require('../routes/file.routes');
const notesRouter = require('../routes/notes.routes');
const pyqRouter = require('../routes/pyq.routes');
const eventRouter = require('../routes/event.routes');
const adminRouter = require('../routes/admin.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

const originalCollection = firebase.db.collection;

/**
 * OrderBy-capable stand-in for the stock fake (which has `limit` but no
 * `orderBy`), mirroring server/__tests__/firebase-data-orderby-improve.test.js
 * plus `count()` aggregation (0 documents read, like Firestore) and the
 * `id` -> documentId translation the real service uses for `id` filters.
 * Production Firestore answers orderBy+limit server-side, so this is the
 * backend that makes the pushed-down read saving measurable; a separate
 * describe block re-runs key cases against the stock fake (missing-index /
 * no-orderBy fallback) to prove identical results there.
 */
function installOrderByCapableCollection() {
  function applyQuery(collection, filters, order, limitN) {
    let docs = firebase.__all(collection).map((doc) => ({ ...doc }));
    for (const { field, op, value } of filters) {
      const actualField = field && field.__documentId ? 'id' : field;
      docs = docs.filter((doc) => {
        const actual = doc[actualField];
        if (op === '==') return actual === value;
        if (op === 'in') return Array.isArray(value) && value.includes(actual);
        if (op === 'array-contains') return Array.isArray(actual) && actual.includes(value);
        // Firestore `!=` excludes documents missing the field; the null
        // form additionally excludes explicit nulls (existence filter).
        if (op === '!=') return value === null
          ? (actual !== undefined && actual !== null)
          : (actual !== undefined && actual !== value);
        throw new Error(`Unsupported fake operator: ${op}`);
      });
    }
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
    return docs;
  }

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
      return {
        get: async () => {
          firebase.__stats.queries += 1;
          return { data: () => ({ count: applyQuery(collection, filters, null, null).length }) };
        }
      };
    },
    async get() {
      const docs = applyQuery(collection, filters, order, limitN);
      firebase.__stats.queries += 1;
      firebase.__stats.documentsRead += docs.length;
      return {
        docs: docs.map((doc) => ({ id: doc.id, data: () => ({ ...doc }) })),
        size: docs.length,
        empty: docs.length === 0
      };
    }
  });

  firebase.db.collection = (name) => {
    const original = originalCollection(name);
    const query = makeQuery(name);
    query.doc = original.doc;
    query.add = original.add;
    return query;
  };
}

const isoAt = (minute) => new Date(Date.UTC(2025, 0, 1) + minute * 60000).toISOString();
const pad3 = (value) => String(value).padStart(3, '0');

async function measure(label, run) {
  const before = { ...firebase.__stats };
  const res = await run();
  const reads = firebase.__stats.documentsRead - before.documentsRead;
  const queries = firebase.__stats.queries - before.queries;
  console.log(`MEASURE ${label} reads=${reads} queries=${queries}`);
  return { res, reads, queries };
}

describe('perf list pushdown (orderBy-capable backend)', () => {
  let api;
  let tokens;

  beforeAll(() => {
    installOrderByCapableCollection();
    api = startHarness('/api/forum', forumRouter, {
      extraRoutes: [
        { path: '/api/files', router: fileRouter },
        { path: '/api/notes', router: notesRouter },
        { path: '/api/pyq', router: pyqRouter },
        { path: '/api/events', router: eventRouter },
        { path: '/api/admin', router: adminRouter }
      ]
    });
    tokens = {
      student: tokenFor(USERS.student),
      teacher: tokenFor(USERS.teacher),
      admin: tokenFor(USERS.admin)
    };
  });

  afterAll(async () => {
    firebase.db.collection = originalCollection;
    await api.close();
  });

  beforeEach(() => {
    installOrderByCapableCollection();
    firebase.__reset();
    guard.clearLiveUserCache();
    Object.values(USERS).forEach((user) => firebase.__seed('users', user.id, user));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  function seedQuestions(count = 120) {
    for (let i = 0; i < count; i += 1) {
      firebase.__seed('forum_questions', `q${pad3(i)}`, {
        user_id: 'STU1',
        author_name: 'Asha Student',
        title: i === 0 ? 'needle oldest topic' : `Question ${i}`,
        description: 'body',
        category: 'gen',
        tags: 'dsa',
        status: 'open',
        answer_count: 0,
        upvotes: i === 5 ? 999 : 0,
        created_at: isoAt(i)
      });
    }
  }

  describe('forum GET /questions pagination pushdown', () => {
    test('newest page 1 reads only the page, total still exact', async () => {
      seedQuestions();
      const { res, reads } = await measure('forum newest page1', () => api.get('/api/forum/questions?page=1&limit=10'));
      expect(res.status).toBe(200);
      expect(res.body.questions.map((q) => q.title)).toEqual(
        Array.from({ length: 10 }, (_, k) => `Question ${119 - k}`)
      );
      expect(res.body.pagination).toEqual({ page: 1, limit: 10, total: 120, totalPages: 12 });
      expect(reads).toBe(10);
    });

    test('newest page 2 reads offset+limit and slices the right window', async () => {
      seedQuestions();
      const { res, reads } = await measure('forum newest page2', () => api.get('/api/forum/questions?page=2&limit=10'));
      expect(res.body.questions.map((q) => q.title)).toEqual(
        Array.from({ length: 10 }, (_, k) => `Question ${109 - k}`)
      );
      expect(res.body.pagination).toEqual({ page: 2, limit: 10, total: 120, totalPages: 12 });
      expect(reads).toBe(20);
    });

    test('oldest page 1 reads only the page in ascending order', async () => {
      seedQuestions();
      const { res, reads } = await measure('forum oldest page1', () => api.get('/api/forum/questions?sortBy=oldest&page=1&limit=10'));
      expect(res.body.questions[0].title).toBe('needle oldest topic');
      expect(res.body.questions[9].title).toBe('Question 9');
      expect(res.body.pagination.total).toBe(120);
      expect(reads).toBe(10);
    });

    test('category filter is counted exactly on the fast path', async () => {
      seedQuestions();
      const { res, reads } = await measure('forum category page1', () => api.get('/api/forum/questions?category=gen&page=1&limit=10'));
      expect(res.body.pagination.total).toBe(120);
      expect(reads).toBe(10);
      const none = await api.get('/api/forum/questions?category=nope&page=1&limit=10');
      expect(none.body.pagination).toEqual({ page: 1, limit: 10, total: 0, totalPages: 1 });
      expect(none.body.questions).toEqual([]);
    });

    test('legacy row missing created_at: pushed total counts reachable rows only', async () => {
      for (let i = 0; i < 12; i += 1) {
        firebase.__seed('forum_questions', `q${pad3(i)}`, {
          user_id: 'STU1', author_name: 'Asha Student', title: `Question ${i}`,
          description: 'body', category: 'gen', tags: 'dsa', status: 'open',
          answer_count: 0, upvotes: 0, created_at: isoAt(i)
        });
      }
      // Legacy/imported row with no created_at: Firestore orderBy(created_at)
      // can never return it, so it must not inflate total/totalPages.
      firebase.__seed('forum_questions', 'q-legacy', {
        user_id: 'STU1', author_name: 'Asha Student', title: 'Legacy no-date question',
        description: 'body', category: 'gen', tags: 'dsa', status: 'open',
        answer_count: 0, upvotes: 0
      });

      const { res, reads } = await measure('forum legacy missing created_at page1', () => api.get('/api/forum/questions?page=1&limit=10'));
      expect(res.body.questions.map((q) => q.title)).toEqual(
        Array.from({ length: 10 }, (_, k) => `Question ${11 - k}`)
      );
      expect(res.body.pagination).toEqual({ page: 1, limit: 10, total: 12, totalPages: 2 });
      expect(reads).toBe(10); // existence-scoped count is an aggregation (0 docs)

      const page2 = await api.get('/api/forum/questions?page=2&limit=10');
      expect(page2.body.questions.map((q) => q.title)).toEqual(['Question 1', 'Question 0']);
      expect(page2.body.pagination).toEqual({ page: 2, limit: 10, total: 12, totalPages: 2 });

      // Walking every page surfaces exactly the stamped rows: no short last
      // page, no phantom page for the unreachable legacy row.
      const seen = [];
      for (let page = 1; page <= 3; page += 1) {
        const resPage = await api.get(`/api/forum/questions?page=${page}&limit=5`);
        expect(resPage.body.pagination.total).toBe(12);
        seen.push(...resPage.body.questions.map((q) => q.id));
      }
      expect(seen).toHaveLength(12);
      expect(seen).not.toContain('q-legacy');

      const oldest = await api.get('/api/forum/questions?sortBy=oldest&page=1&limit=10');
      expect(oldest.body.questions[0].title).toBe('Question 0');
      expect(oldest.body.pagination.total).toBe(12);
    });

    test('search still post-filters the full matching set (no limit push)', async () => {
      seedQuestions();
      const { res, reads } = await measure('forum search needle', () => api.get('/api/forum/questions?search=needle'));
      expect(res.body.questions.map((q) => q.title)).toEqual(['needle oldest topic']);
      expect(res.body.pagination.total).toBe(1);
      // Search narrows after the read, so a server limit would drop the hit.
      expect(reads).toBe(120);
    });

    test('popular and unanswered sorts keep in-memory semantics', async () => {
      seedQuestions();
      const popular = await measure('forum popular page1', () => api.get('/api/forum/questions?sortBy=popular&page=1&limit=2'));
      expect(popular.res.body.questions[0].title).toBe('Question 5');
      expect(popular.res.body.pagination.total).toBe(120);
      const unanswered = await api.get('/api/forum/questions?sortBy=unanswered&page=1&limit=3');
      expect(unanswered.body.questions.map((q) => q.title)).toEqual(['Question 119', 'Question 118', 'Question 117']);
      expect(unanswered.body.pagination.total).toBe(120);
    });
  });

  describe('files GET / pagination pushdown', () => {
    function seedFiles(count = 120) {
      for (let i = 0; i < count; i += 1) {
        firebase.__seed('files', `f${pad3(i)}`, {
          original_name: i === 0 ? 'needle-file.pdf' : `file-${i}.pdf`,
          category: 'lec',
          subject: 'Maths',
          approved: true,
          uploaded_by: 'TCH1',
          created_at: isoAt(i)
        });
      }
    }

    test('student page 1 reads only the page (+1 session-guard user read)', async () => {
      seedFiles();
      const { res, reads } = await measure('files page1', () => api.get('/api/files?page=1&limit=10', { token: tokens.student }));
      expect(res.status).toBe(200);
      expect(res.body.data.files.map((f) => f.id)).toEqual(
        Array.from({ length: 10 }, (_, k) => `f${pad3(119 - k)}`)
      );
      expect(res.body.data.pagination).toEqual({ page: 1, limit: 10, total: 120, totalPages: 12 });
      expect(reads).toBe(11);
    });

    test('page 2 reads offset+limit via one ordered query (+1 auth read)', async () => {
      seedFiles();
      const { res, reads } = await measure('files page2', () => api.get('/api/files?page=2&limit=10', { token: tokens.student }));
      expect(res.body.data.files.map((f) => f.id)).toEqual(
        Array.from({ length: 10 }, (_, k) => `f${pad3(109 - k)}`)
      );
      expect(res.body.data.pagination.total).toBe(120);
      expect(reads).toBe(21);
    });

    test('legacy row missing created_at: pushed total counts reachable rows only', async () => {
      seedFiles(12);
      firebase.__seed('files', 'f-legacy', {
        original_name: 'legacy-file.pdf', category: 'lec', subject: 'Maths',
        approved: true, uploaded_by: 'TCH1'
      });

      const { res, reads } = await measure('files legacy missing created_at page1', () => api.get('/api/files?page=1&limit=10', { token: tokens.student }));
      expect(res.body.data.files.map((f) => f.id)).toEqual(
        Array.from({ length: 10 }, (_, k) => `f${pad3(11 - k)}`)
      );
      expect(res.body.data.pagination).toEqual({ page: 1, limit: 10, total: 12, totalPages: 2 });
      expect(reads).toBe(11); // page rows + 1 session-guard user read; count is aggregated

      const page2 = await api.get('/api/files?page=2&limit=10', { token: tokens.student });
      expect(page2.body.data.files.map((f) => f.id)).toEqual(['f001', 'f000']);
      expect(page2.body.data.pagination).toEqual({ page: 2, limit: 10, total: 12, totalPages: 2 });
    });

    test('search still post-filters (no limit push when search narrows)', async () => {
      seedFiles();
      const { res, reads } = await measure('files search needle', () => api.get('/api/files?search=needle', { token: tokens.student }));
      expect(res.body.data.files.map((f) => f.id)).toEqual(['f000']);
      expect(res.body.data.pagination.total).toBe(1);
      expect(reads).toBe(121); // 120 matching approved + 1 auth user read
    });
  });

  describe('notes type filter pushdown', () => {
    function seedNotes(count = 120) {
      for (let i = 0; i < count; i += 1) {
        firebase.__seed('notes', `n${pad3(i)}`, {
          title: `Note ${i}`,
          subject: 'Maths',
          branch: 'CSE',
          semester: 3,
          type: i < 100 ? 'lecture' : 'video',
          description: '',
          file_path: `n${i}.pdf`,
          file_size: '1.00 MB',
          uploaded_by: 'TCH1',
          status: 'approved',
          created_at: isoAt(i)
        });
      }
    }

    test('?type=video reads only video notes of the pushed status+branch set', async () => {
      seedNotes();
      const { res, reads } = await measure('notes ?type=video', () => api.get('/api/notes?type=video', { token: tokens.student }));
      expect(res.status).toBe(200);
      expect(res.body.notes).toHaveLength(20);
      expect(new Set(res.body.notes.map((n) => n.type))).toEqual(new Set(['video']));
      // 20 pushed matches + 1 uploader lookup (TCH1) + 1 auth user read.
      expect(reads).toBe(22);
    });

    test('no type param still returns the full approved branch list', async () => {
      seedNotes();
      const { res, reads } = await measure('notes no type', () => api.get('/api/notes', { token: tokens.student }));
      expect(res.body.notes).toHaveLength(120);
      expect(reads).toBe(122);
    });
  });

  describe('notes GET /favorites/list reads only favourited notes', () => {
    test('chunked id+status pushdown, created_at desc order preserved', async () => {
      for (let i = 0; i < 120; i += 1) {
        firebase.__seed('notes', `n${pad3(i)}`, {
          title: `Note ${i}`,
          subject: 'Maths',
          branch: 'CSE',
          semester: 3,
          type: 'lecture',
          description: '',
          file_path: `n${i}.pdf`,
          file_size: '1.00 MB',
          uploaded_by: 'TCH1',
          status: 'approved',
          created_at: isoAt(i)
        });
      }
      firebase.__seed('notes', 'npend', {
        title: 'Pending favourite', subject: 'Maths', branch: 'CSE', semester: 3, type: 'lecture',
        description: '', file_path: 'npend.pdf', file_size: '1.00 MB', uploaded_by: 'TCH1',
        status: 'pending', created_at: isoAt(500)
      });
      firebase.__seed('note_favorites', 'fav1', { note_id: 'n118', user_id: 'STU1', created_at: isoAt(600) });
      firebase.__seed('note_favorites', 'fav2', { note_id: 'n119', user_id: 'STU1', created_at: isoAt(601) });
      firebase.__seed('note_favorites', 'fav3', { note_id: 'npend', user_id: 'STU1', created_at: isoAt(602) });
      firebase.__seed('note_favorites', 'fav4', { note_id: 'n000', user_id: 'STU2', created_at: isoAt(603) });

      const { res, reads } = await measure('notes favorites/list', () => api.get('/api/notes/favorites/list', { token: tokens.student }));
      expect(res.status).toBe(200);
      expect(res.body.favorites.map((n) => n.id)).toEqual(['n119', 'n118']);
      // favorites(3 for STU1) + pushed notes(2 approved of 3 ids) + enrich:
      // uploader lookup(1) + STU1 favorites again(3) + downloads(0) + auth(1)
      expect(reads).toBe(10);
    });
  });

  describe('pyq GET /papers examType filter pushdown', () => {
    function seedPapers(count = 120) {
      for (let i = 0; i < count; i += 1) {
        firebase.__seed('pyq_papers', `p${pad3(i)}`, {
          subject: 'Maths',
          subject_code: 'MA101',
          year: 2024,
          semester: 1,
          exam_type: i < 30 ? 'end' : 'mid',
          downloads: i,
          uploaded_by: 'STU1',
          uploaded_at: isoAt(i)
        });
      }
    }

    test('?examType=end reads only matching papers (+uploader +auth)', async () => {
      seedPapers();
      const { res, reads } = await measure('pyq ?examType=end', () => api.get('/api/pyq/papers?examType=end&limit=10', { token: tokens.student }));
      expect(res.status).toBe(200);
      expect(res.body.pagination).toEqual({ page: 1, limit: 10, total: 30, totalPages: 3 });
      expect(res.body.papers).toHaveLength(10);
      expect(new Set(res.body.papers.map((p) => p.exam_type))).toEqual(new Set(['end']));
      // 30 pushed matches + 1 uploader lookup (STU1) + 1 auth user read.
      expect(reads).toBe(32);
    });

    test('no examType still scans (substring/year filters are not pushable)', async () => {
      seedPapers();
      const { res, reads } = await measure('pyq no examType', () => api.get('/api/pyq/papers?limit=10', { token: tokens.student }));
      expect(res.body.pagination.total).toBe(120);
      expect(reads).toBe(122); // 120 scan + uploader(1) + auth(1)
    });
  });

  describe('events GET / legacy registration counts', () => {
    test('only registrations of legacy (counter-less) events are read', async () => {
      firebase.__seed('events', 'ev-old', {
        title: 'Legacy Event', event_date: '2025-01-01', is_active: true, created_at: isoAt(1), created_by: 'TCH1'
      });
      firebase.__seed('events', 'ev-new', {
        title: 'Counted Event', event_date: '2025-02-01', is_active: true,
        registration_count: 5, created_at: isoAt(2), created_by: 'TCH1'
      });
      firebase.__seed('events', 'ev-inactive', {
        title: 'Cancelled Event', event_date: '2025-03-01', is_active: false, created_at: isoAt(3), created_by: 'TCH1'
      });
      firebase.__seed('event_registrations', 'r-old-1', { event_id: 'ev-old', user_id: 'STU1' });
      firebase.__seed('event_registrations', 'r-old-2', { event_id: 'ev-old', user_id: 'STU2' });
      for (let i = 0; i < 200; i += 1) {
        firebase.__seed('event_registrations', `ghost${i}`, { event_id: 'ghost-event', user_id: `U${i}` });
      }

      const { res, reads } = await measure('events legacy counts', () => api.get('/api/events'));
      expect(res.status).toBe(200);
      expect(res.body.data.map((e) => e.id)).toEqual(['ev-new', 'ev-old']);
      expect(res.body.data.map((e) => e.registration_count)).toEqual([5, 2]);
      // 3 events scanned (multi-field order, no limit push) + 2 legacy rows.
      expect(reads).toBe(5);
    });
  });

  describe('admin GET /activity-log pushed totals', () => {
    test('legacy row missing created_at: total counts reachable rows on every page', async () => {
      for (let i = 0; i < 12; i += 1) {
        firebase.__seed('activity_log', `l${pad3(i)}`, {
          action: 'x', user_id: 'TCH1', entity_type: 'marks',
          summary: `log ${i}`, created_at: isoAt(i)
        });
      }
      firebase.__seed('activity_log', 'l-legacy', {
        action: 'x', user_id: 'TCH1', entity_type: 'marks', summary: 'legacy log'
      });

      const page1 = await api.get('/api/admin/activity-log?limit=5&page=1', { token: tokens.admin });
      expect(page1.body.data.map((e) => e.id)).toEqual(['l011', 'l010', 'l009', 'l008', 'l007']);
      expect(page1.body.pagination).toEqual({ page: 1, limit: 5, total: 12, totalPages: 3 });

      // Page 2+ uses the same limit=offset+limit pushdown window, so the
      // reachable set (and therefore the total) agrees on every page.
      const page2 = await api.get('/api/admin/activity-log?limit=5&page=2', { token: tokens.admin });
      expect(page2.body.data.map((e) => e.id)).toEqual(['l006', 'l005', 'l004', 'l003', 'l002']);
      expect(page2.body.pagination.total).toBe(12);

      const page3 = await api.get('/api/admin/activity-log?limit=5&page=3', { token: tokens.admin });
      expect(page3.body.data.map((e) => e.id)).toEqual(['l001', 'l000']);
      expect(page3.body.pagination).toEqual({ page: 3, limit: 5, total: 12, totalPages: 3 });
    });
  });

  describe('stock fake fallback (no orderBy support) returns identical pages', () => {
    beforeEach(() => {
      firebase.db.collection = originalCollection;
    });

    afterEach(() => {
      installOrderByCapableCollection();
    });

    test('forum page 2 + total are correct when ordered pushdown degrades', async () => {
      seedQuestionsList();
      const res = await api.get('/api/forum/questions?page=2&limit=10');
      expect(res.body.questions.map((q) => q.title)).toEqual(
        Array.from({ length: 10 }, (_, k) => `Question ${109 - k}`)
      );
      expect(res.body.pagination).toEqual({ page: 2, limit: 10, total: 120, totalPages: 12 });
    });

    test('files page 2 + total are correct when ordered pushdown degrades', async () => {
      for (let i = 0; i < 120; i += 1) {
        firebase.__seed('files', `f${pad3(i)}`, {
          original_name: `file-${i}.pdf`, category: 'lec', subject: 'Maths',
          approved: true, uploaded_by: 'TCH1', created_at: isoAt(i)
        });
      }
      const res = await api.get('/api/files?page=2&limit=10', { token: tokens.student });
      expect(res.body.data.files.map((f) => f.id)).toEqual(
        Array.from({ length: 10 }, (_, k) => `f${pad3(109 - k)}`)
      );
      expect(res.body.data.pagination.total).toBe(120);
    });

    // Documented divergence: without orderBy support the scan fallback still
    // returns legacy rows missing created_at (sorted last on desc), while
    // the fast-path total is existence-scoped to the rows a pushed
    // orderBy(created_at) could return. Pushed mode is self-consistent
    // (see the orderBy-capable tests above); fallback keeps legacy rows
    // visible instead of silently dropping them.
    test('forum fallback still returns the missing-created_at row (sorted last)', async () => {
      for (let i = 0; i < 3; i += 1) {
        firebase.__seed('forum_questions', `q${pad3(i)}`, {
          user_id: 'STU1', author_name: 'Asha Student', title: `Question ${i}`,
          description: 'body', category: 'gen', tags: 'dsa', status: 'open',
          answer_count: 0, upvotes: 0, created_at: isoAt(i)
        });
      }
      firebase.__seed('forum_questions', 'q-legacy', {
        user_id: 'STU1', author_name: 'Asha Student', title: 'Legacy no-date question',
        description: 'body', category: 'gen', tags: 'dsa', status: 'open',
        answer_count: 0, upvotes: 0
      });

      const page1 = await api.get('/api/forum/questions?page=1&limit=2');
      expect(page1.body.questions.map((q) => q.title)).toEqual(['Question 2', 'Question 1']);
      expect(page1.body.pagination.total).toBe(3);

      const page2 = await api.get('/api/forum/questions?page=2&limit=2');
      expect(page2.body.questions.map((q) => q.title)).toEqual(['Question 0', 'Legacy no-date question']);
      expect(page2.body.pagination.total).toBe(3);
    });

    test('files fallback still returns the missing-created_at row (sorted last)', async () => {
      for (let i = 0; i < 3; i += 1) {
        firebase.__seed('files', `f${pad3(i)}`, {
          original_name: `file-${i}.pdf`, category: 'lec', subject: 'Maths',
          approved: true, uploaded_by: 'TCH1', created_at: isoAt(i)
        });
      }
      firebase.__seed('files', 'f-legacy', {
        original_name: 'legacy-file.pdf', category: 'lec', subject: 'Maths',
        approved: true, uploaded_by: 'TCH1'
      });

      const page1 = await api.get('/api/files?page=1&limit=2', { token: tokens.student });
      expect(page1.body.data.files.map((f) => f.id)).toEqual(['f002', 'f001']);
      expect(page1.body.data.pagination.total).toBe(3);

      const page2 = await api.get('/api/files?page=2&limit=2', { token: tokens.student });
      expect(page2.body.data.files.map((f) => f.id)).toEqual(['f000', 'f-legacy']);
      expect(page2.body.data.pagination.total).toBe(3);
    });

    function seedQuestionsList(count = 120) {
      for (let i = 0; i < count; i += 1) {
        firebase.__seed('forum_questions', `q${pad3(i)}`, {
          user_id: 'STU1', author_name: 'Asha Student', title: `Question ${i}`,
          description: 'body', category: 'gen', tags: 'dsa', status: 'open',
          answer_count: 0, upvotes: 0, created_at: isoAt(i)
        });
      }
    }
  });
});
