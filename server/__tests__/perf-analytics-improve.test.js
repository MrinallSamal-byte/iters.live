/** @jest-environment node */

/**
 * Performance slice: /admin/stats, /admin/activity-log and the analytics
 * overview/count endpoints must produce identical responses while reading
 * far fewer documents. Counts are asserted with the fake Firestore's
 * __stats counters (documentsRead counts documents a query returns, count
 * aggregations return none — the same split the orderBy test relies on).
 *
 * Seed sizes: 20 users (12 students: CSE 8 / ECE 4; 6 teachers: CSE 4 /
 * ECE 2; 2 admins with department:null), 15 files (9 approved, 4 pending,
 * 2 without `approved`), 8 events (3 cancelled), 8 assignments, 6
 * attendance rows, 5 announcements, 25 activity_log rows.
 *
 * Measured before (same seeds, stock fake): /admin/stats 21 docs/11
 * queries, overview 69 docs/4 queries (64 with an orderBy-capable backend),
 * activity-log page (limit=5) 27 docs/2 queries, teacher analytics 11
 * docs/3 queries (10 of them downloaded only to be counted).
 */

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const cacheService = require('../services/cache.service');
const adminRouter = require('../routes/admin.routes');
const analyticsRouter = require('../routes/analytics.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

const originalCollection = firebase.db.collection;

/**
 * OrderBy-capable stand-in (mirrors firebase-data-orderby-improve.test.js):
 * filtering, ordering and limiting happen before the snapshot, and only
 * returned documents count as read — i.e. how prod Firestore pushdown
 * behaves. Delegates doc()/count() to the stock fake so auth and count
 * aggregations keep working unchanged.
 */
function installOrderByCapableCollection() {
  const data = require('../services/firebase-data.service');
  const makeQuery = (name, filters = [], order = null, limitN = null) => ({
    where(field, op, value) { return makeQuery(name, [...filters, { field, op, value }], order, limitN); },
    orderBy(field, direction) { return makeQuery(name, filters, { field, direction }, limitN); },
    limit(count) { return makeQuery(name, filters, order, count); },
    doc(id) { return originalCollection(name).doc(id); },
    count() {
      // Answered locally via the service's applyFilters (0 documents read,
      // like an aggregation): delegating to the stock fake cannot evaluate
      // the `!= null` existence filter the activity-log total now carries
      // (the stock fake throws on `!=`), which would degrade the count to
      // a 25-document scan in this backend too.
      return {
        get: async () => {
          const translated = filters.map((filter) => ({
            ...filter,
            field: (filter.field && filter.field.__documentId) ? 'id' : filter.field
          }));
          const found = data.applyFilters(firebase.__all(name), translated);
          firebase.__stats.queries += 1;
          return { data: () => ({ count: found.length }) };
        }
      };
    },
    async get() {
      const translated = filters.map((filter) => ({
        ...filter,
        field: (filter.field && filter.field.__documentId) ? 'id' : filter.field
      }));
      let docs = data.applyFilters(firebase.__all(name), translated);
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

function seedAll() {
  firebase.__reset();
  guard.clearLiveUserCache();
  for (let i = 1; i <= 8; i += 1) firebase.__seed('users', `SC${i}`, { id: `SC${i}`, name: `Stu CSE ${i}`, role: 'student', department: 'CSE', year: 3, section: 'A', is_active: true });
  for (let i = 1; i <= 4; i += 1) firebase.__seed('users', `SE${i}`, { id: `SE${i}`, name: `Stu ECE ${i}`, role: 'student', department: 'ECE', year: 2, section: 'B', is_active: true });
  for (let i = 1; i <= 4; i += 1) firebase.__seed('users', `TC${i}`, { id: `TC${i}`, name: `Teach CSE ${i}`, role: 'teacher', department: 'CSE', is_active: true });
  for (let i = 1; i <= 2; i += 1) firebase.__seed('users', `TE${i}`, { id: `TE${i}`, name: `Teach ECE ${i}`, role: 'teacher', department: 'ECE', is_active: true });
  firebase.__seed('users', 'ADM1', { ...USERS.admin, id: 'ADM1', department: null, is_active: true });
  firebase.__seed('users', 'ADM2', { ...USERS.admin, id: 'ADM2', name: 'Admin Two', department: null, is_active: true });
  for (let i = 1; i <= 9; i += 1) firebase.__seed('files', `f${i}`, { approved: true, file_size: 10 });
  for (let i = 10; i <= 13; i += 1) firebase.__seed('files', `f${i}`, { approved: false, file_size: 10 });
  firebase.__seed('files', 'f14', { file_size: 5 });
  firebase.__seed('files', 'f15', { file_size: 5 });
  for (let i = 1; i <= 4; i += 1) firebase.__seed('events', `ev${i}`, { is_active: true });
  for (let i = 5; i <= 7; i += 1) firebase.__seed('events', `ev${i}`, { is_active: false });
  firebase.__seed('events', 'ev8', {});
  for (let i = 1; i <= 7; i += 1) firebase.__seed('assignments', `as${i}`, { created_by: 'TC1' });
  firebase.__seed('assignments', 'asX', { created_by: 'TC2' });
  ['present', 'present', 'late', 'absent', 'present', 'absent']
    .forEach((status, i) => firebase.__seed('attendance', `at${i}`, { student_id: 'SC1', status, date: '2025-03-01' }));
  for (let i = 1; i <= 5; i += 1) firebase.__seed('announcements', `an${i}`, { title: `A${i}` });
  for (let i = 1; i <= 25; i += 1) {
    firebase.__seed('activity_log', `log${i}`, {
      action: i % 5 === 0 ? 'marks_upload' : 'other_action',
      user_id: 'TC1',
      entity_type: 'marks',
      created_at: `2025-02-${String(i).padStart(2, '0')}T00:00:00.000Z`,
      summary: `log ${i}`
    });
  }
  firebase.__seed('timetable', 'tt0', { teacher_id: 'TC1' });
  firebase.__seed('timetable', 'tt1', { teacher_id: 'TC1' });
  firebase.__seed('marks', 'mk0', { uploaded_by: 'TC1', student_id: 'SC1' });
  firebase.__seed('marks', 'mk1', { uploaded_by: 'TC2', student_id: 'SC1' });
}

describe('perf: admin stats + analytics aggregate with fewer document reads', () => {
  let adminApi;
  let analyticsApi;
  let admin;
  let studentSc1;

  beforeAll(() => {
    adminApi = startHarness('/api/admin', adminRouter);
    analyticsApi = startHarness('/api/analytics', analyticsRouter);
    admin = tokenFor(USERS.admin);
    studentSc1 = tokenFor({
      id: 'SC1', registration_number: 'SC1', name: 'Stu CSE 1', email: 'sc1@iter.edu',
      role: 'student', department: 'CSE', year: 3, section: 'A', is_active: true
    });
  });

  afterAll(async () => {
    await adminApi.close();
    await analyticsApi.close();
  });

  beforeEach(async () => {
    seedAll();
    // Cached routes (stats/overview) must not leak across tests, the same
    // flush other cache-touching suites do in their beforeEach.
    await cacheService.flush().catch(() => {});
    firebase.__stats.queries = 0;
    firebase.__stats.documentsRead = 0;
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    firebase.db.collection = originalCollection;
    jest.restoreAllMocks();
  });

  function resetStats() {
    firebase.__stats.queries = 0;
    firebase.__stats.documentsRead = 0;
  }

  const expectedStatsData = {
    total_departments: 2,
    total_students: 12,
    total_teachers: 6,
    total_admins: 2,
    total_files: 15,
    total_assignments: 8,
    total_events: 5,
    total_announcements: 5,
    totalDepartments: 2,
    totalUsers: 20,
    totalStudents: 12,
    totalTeachers: 6,
    totalAdmins: 2,
    totalFiles: 15,
    totalAssignments: 8,
    totalEvents: 5,
    totalAnnouncements: 5,
    avgAttendance: 66.7,
    departments: [{ name: 'CSE', total: 12 }, { name: 'ECE', total: 6 }],
    // Portal health (features round): seeded students carry no portal
    // fields, so all 12 are not-connected and never synced.
    portalHealth: { connected: 0, notConnected: 12, neverSynced: 12 }
  };

  describe('GET /admin/stats', () => {
    test('canonical departments: counts only, no users downloaded (was 21 docs / 11 queries)', async () => {
      const res = await adminApi.get('/api/admin/stats', { token: admin });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, data: expectedStatsData });
      // 1 = the session-guard lookup of the admin record; handler numbers
      // are count aggregations (0 documents) except portalHealth, which
      // needs student-level fields and reads the 12 students once per
      // cache miss. 19 queries = 18 aggregations + 1 filtered students pass.
      expect(firebase.__stats.documentsRead).toBe(13);
      expect(firebase.__stats.queries).toBe(19);
    });

    test('second request within the 60s TTL is served from the analytics cache (0 reads)', async () => {
      const first = await adminApi.get('/api/admin/stats', { token: admin });
      expect(first.status).toBe(200);

      resetStats();
      const second = await adminApi.get('/api/admin/stats', { token: admin });

      expect(second.status).toBe(200);
      expect(second.body).toEqual(first.body);
      expect(firebase.__stats.documentsRead).toBe(0);
      expect(firebase.__stats.queries).toBe(0);
    });

    test('invalidating the analytics: pattern (what attendance/marks writes do) forces a recompute', async () => {
      await adminApi.get('/api/admin/stats', { token: admin });

      await cacheService.invalidateAnalytics();
      guard.clearLiveUserCache();
      resetStats();
      const res = await adminApi.get('/api/admin/stats', { token: admin });

      expect(res.body.data).toEqual(expectedStatsData);
      expect(firebase.__stats.documentsRead).toBe(13);
      expect(firebase.__stats.queries).toBe(19);
    });

    test('a non-admin is still refused even though the admin response is cached', async () => {
      expect((await adminApi.get('/api/admin/stats', { token: admin })).status).toBe(200);

      resetStats();
      const res = await adminApi.get('/api/admin/stats', { token: studentSc1 });
      expect(res.status).toBe(403);
    });

    test('custom or missing departments fall back to a listing and keep the exact breakdown', async () => {
      firebase.__seed('users', 'CUSTOM1', { id: 'CUSTOM1', name: 'Custom Dept', role: 'student', department: 'AI&DS', is_active: true });
      firebase.__seed('users', 'NODEPT1', { id: 'NODEPT1', name: 'No Dept Teacher', role: 'teacher', is_active: true });

      const res = await adminApi.get('/api/admin/stats', { token: admin });

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        total_departments: 3,
        total_students: 13,
        total_teachers: 7,
        totalUsers: 22,
        departments: [
          { name: 'AI&DS', total: 1 },
          { name: 'CSE', total: 12 },
          { name: 'ECE', total: 6 }
        ]
      });
      // Fallback path: 1 auth lookup + 22 listed users; aggregations read none.
      expect(firebase.__stats.documentsRead).toBe(23);
    });

    test('explicit-null departments take the fast path and are excluded from the breakdown', async () => {
      // seedAll admins already carry department:null (fast-path test above);
      // one more null-department student must not appear as a department.
      firebase.__seed('users', 'NULL1', { id: 'NULL1', name: 'Null Dept', role: 'student', department: null, is_active: true });

      const res = await adminApi.get('/api/admin/stats', { token: admin });

      expect(res.body.data.departments).toEqual([{ name: 'CSE', total: 12 }, { name: 'ECE', total: 6 }]);
      expect(res.body.data.total_students).toBe(13);
      // 1 guard lookup + 13 students read for portalHealth.
      expect(firebase.__stats.documentsRead).toBe(14);
    });
  });

  describe('GET /analytics/overview', () => {
    const expectedOverviewStats = {
      total_students: 12,
      total_teachers: 6,
      approved_files: 9,
      pending_files: 4,
      active_events: 5,
      total_storage: 140
    };

    test('stock fake: users/events are counted, only files (for the storage sum) and activity are read', async () => {
      const res = await analyticsApi.get('/api/analytics/overview', { token: admin });

      expect(res.status).toBe(200);
      expect(res.body.data.stats).toEqual(expectedOverviewStats);
      expect(res.body.data.recentActivity).toHaveLength(20);
      expect(res.body.data.recentActivity[0].id).toBe('log25');
      expect(res.body.data.recentActivity[19].id).toBe('log6');
      // 1 auth + 15 files + 25 activity_log (stock fake has no orderBy, so
      // the limited fetch falls back to a scan). Was 69 docs / 4 queries.
      expect(firebase.__stats.documentsRead).toBe(41);
      expect(firebase.__stats.queries).toBe(6);
    });

    test('orderBy-capable backend: activity pushdown reads only the 20 returned rows', async () => {
      installOrderByCapableCollection();

      const res = await analyticsApi.get('/api/analytics/overview', { token: admin });

      expect(res.status).toBe(200);
      expect(res.body.data.stats).toEqual(expectedOverviewStats);
      expect(res.body.data.recentActivity.map((entry) => entry.id)).toEqual(
        Array.from({ length: 20 }, (_, i) => `log${25 - i}`)
      );
      // 1 auth + 15 files + 20 activity. Was 64 docs / 4 queries.
      expect(firebase.__stats.documentsRead).toBe(36);
      expect(firebase.__stats.queries).toBe(6);
    });
  });

  describe('GET /analytics/teacher/:teacherId', () => {
    test('counts only: no documents downloaded for the three lengths (was 11 docs)', async () => {
      const res = await analyticsApi.get('/api/analytics/teacher/TC1', { token: admin });

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ assignmentsCreated: 7, timetableSlots: 2, marksUploaded: 1 });
      expect(firebase.__stats.documentsRead).toBe(1); // session-guard lookup only
      expect(firebase.__stats.queries).toBe(3);
    });
  });

  describe('GET /analytics/attendance-patterns', () => {
    test('no filters: only students are read (was all 20 users, 27 docs)', async () => {
      const res = await analyticsApi.get('/api/analytics/attendance-patterns', { token: admin });

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([
        { studentId: 'SC1', name: 'Stu CSE 1', totalClasses: 6, present: 4, attendanceRate: 66.67 }
      ]);
      // 1 auth + 12 students (role pushed) + 6 attendance rows.
      expect(firebase.__stats.documentsRead).toBe(19);
    });

    test('department/year/section filters keep the same rows (year compares as a string)', async () => {
      const cse = await analyticsApi.get('/api/analytics/attendance-patterns?department=CSE&year=3&section=A', { token: admin });
      expect(cse.body.data).toEqual([
        { studentId: 'SC1', name: 'Stu CSE 1', totalClasses: 6, present: 4, attendanceRate: 66.67 }
      ]);

      await cacheService.flush().catch(() => {});
      guard.clearLiveUserCache();
      resetStats();
      const ece = await analyticsApi.get('/api/analytics/attendance-patterns?department=ECE', { token: admin });
      expect(ece.body.data).toEqual([]);
      // 1 auth + 4 ECE students + 6 attendance rows joined against the set.
      expect(firebase.__stats.documentsRead).toBe(11);
    });
  });

  describe('GET /analytics/subject-comparison and /performance-trend', () => {
    beforeEach(() => {
      firebase.__reset();
      guard.clearLiveUserCache();
      firebase.__seed('users', 'STU1', { ...USERS.student });
      firebase.__seed('users', 'STU2', { ...USERS.student2 });
      firebase.__seed('users', 'ECE9', { id: 'ECE9', name: 'Ece Student', role: 'student', department: 'ECE', year: 3, section: 'A', is_active: true });
      const month = new Date().toISOString().slice(0, 10);
      const mark = (id, studentId, department, subject, obtained) => firebase.__seed('marks', id, {
        student_id: studentId, department, subject, marks_obtained: obtained, total_marks: 100, exam_date: month
      });
      mark('m1', 'STU1', 'CSE', 'Physics', 50);
      mark('m2', 'STU1', 'CSE', 'Maths', 80);
      mark('m3', 'STU2', 'CSE', 'Physics', 30);
      mark('m4', 'STU2', 'CSE', 'Maths', 60);
      mark('m5', 'ECE9', 'ECE', 'Maths', 10);
    });

    test('subject comparison averages only same-department class marks, in subject order', async () => {
      const res = await analyticsApi.get('/api/analytics/subject-comparison', { token: tokenFor(USERS.student) });

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        subjects: ['Physics', 'Maths'],
        studentScores: [50, 80],
        classAverage: [40, 70]
      });
    });

    test('performance trend class average matches the grouped computation', async () => {
      const res = await analyticsApi.get('/api/analytics/performance-trend', { token: tokenFor(USERS.student) });

      expect(res.status).toBe(200);
      expect(res.body.data.studentMarks).toEqual([65]);
      expect(res.body.data.classAverage).toEqual([55]);
      expect(res.body.data.target).toEqual([85]);
      expect(res.body.data.labels).toHaveLength(1);
    });
  });

  describe('GET /admin/activity-log', () => {
    test('stock fake: total is a count aggregation and the page shape is unchanged', async () => {
      const res = await adminApi.get('/api/admin/activity-log?limit=5', { token: admin });

      expect(res.status).toBe(200);
      expect(res.body.data.map((entry) => entry.id)).toEqual(['log25', 'log24', 'log23', 'log22', 'log21']);
      expect(res.body.data[0].user_name).toBe('Teach CSE 1');
      expect(res.body.pagination).toEqual({ page: 1, limit: 5, total: 25, totalPages: 5 });
      // Stock fake: no orderBy, so the page fetch falls back to reading the
      // 25 matching rows then slicing (same docs as before). The total's
      // created_at existence filter (`!= null`) is also unsupported by the
      // stock fake, so its aggregation throws and countRecords falls back
      // to counting a scanned copy in memory (+25 reads, +2 queries over
      // the pre-existence count). Real Firestore accepts `!= null`.
      // 1 auth + 25 counted scan + 25 page scan + 1 actor-name lookup.
      expect(firebase.__stats.documentsRead).toBe(52);
      expect(firebase.__stats.queries).toBe(5);
    });

    test('orderBy-capable backend: first page reads only its 5 rows (was 27 docs)', async () => {
      installOrderByCapableCollection();

      const res = await adminApi.get('/api/admin/activity-log?limit=5', { token: admin });

      expect(res.body.data.map((entry) => entry.id)).toEqual(['log25', 'log24', 'log23', 'log22', 'log21']);
      expect(res.body.pagination).toEqual({ page: 1, limit: 5, total: 25, totalPages: 5 });
      // 1 auth + 5 page rows + 1 actor-name lookup; total is an aggregation.
      expect(firebase.__stats.documentsRead).toBe(7);
      expect(firebase.__stats.queries).toBe(3);
    });

    test('orderBy-capable backend, page 2: identical rows and total (offset+limit window pushdown)', async () => {
      installOrderByCapableCollection();

      const res = await adminApi.get('/api/admin/activity-log?limit=5&page=2', { token: admin });

      expect(res.body.data.map((entry) => entry.id)).toEqual(['log20', 'log19', 'log18', 'log17', 'log16']);
      expect(res.body.pagination).toEqual({ page: 2, limit: 5, total: 25, totalPages: 5 });
      expect(firebase.__stats.documentsRead).toBeLessThanOrEqual(27);
    });

    test('equality filters keep identical rows and total', async () => {
      const res = await adminApi.get('/api/admin/activity-log?action=marks_upload&user_id=TC1', { token: admin });

      expect(res.body.data.map((entry) => entry.id).sort()).toEqual(['log10', 'log15', 'log20', 'log25', 'log5'].sort());
      expect(res.body.pagination).toEqual({ page: 1, limit: 100, total: 5, totalPages: 1 });
    });

    test('date-range filters keep the single-fetch path and identical results', async () => {
      const res = await adminApi.get('/api/admin/activity-log?from=2025-02-10&to=2025-02-12', { token: admin });

      expect(res.body.data.map((entry) => entry.id)).toEqual(['log12', 'log11', 'log10']);
      expect(res.body.pagination).toEqual({ page: 1, limit: 100, total: 3, totalPages: 1 });
      // 1 auth + 25 logs (range not pushable) + 1 actor-name lookup.
      expect(firebase.__stats.documentsRead).toBe(27);
      expect(firebase.__stats.queries).toBe(2);
    });

    test('CSV export returns the same first rows, capped server-side', async () => {
      const res = await adminApi.get('/api/admin/activity-log?format=csv', { token: admin, raw: true });

      expect(res.status).toBe(200);
      const lines = res.text.trim().split('\n');
      expect(lines[0]).toBe('created_at,user_name,actor_role,action,entity_type,entity_id,summary,ip');
      expect(lines).toHaveLength(26);
      expect(lines[1]).toContain('2025-02-25');
      expect(lines[25]).toContain('2025-02-01');
    });
  });
});
