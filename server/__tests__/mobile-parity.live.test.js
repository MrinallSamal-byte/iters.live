/** @jest-environment node */

// Mobile parity service against a configured (fake) Firestore, i.e. "live" mode.
// The sibling mobile-parity.service.test.js runs with no database at all.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const parityService = require('../services/mobile-parity.service');
const adminRouter = require('../routes/admin.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

const isoDay = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

describe('mobile parity (live database)', () => {
  let api;
  let admin;

  beforeAll(() => {
    api = startHarness('/api/admin', adminRouter);
    admin = tokenFor(USERS.admin);
  });

  afterAll(() => api.close());

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    firebase.__seed('users', 'ADM1', { ...USERS.admin });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  describe('announcements', () => {
    const create = (overrides = {}) => api.post('/api/admin/announcements', {
      title: 'Exam notice', content: 'Hall tickets are out', priority: 'urgent', pinned: true, ...overrides
    }, { token: admin });

    test('an announcement created through the API can be edited and deleted by its returned id', async () => {
      const created = await create();
      expect(created.status).toBe(201);
      const { id } = created.body.data;

      // The stored document is reachable under the id the API handed out.
      expect(firebase.__read('announcements', id)).toMatchObject({
        id, title: 'Exam notice', pinned: true, is_pinned: true, created_by: 'Admin One'
      });

      const updated = await api.put(`/api/admin/announcements/${id}`, {
        title: 'Exam notice (updated)', content: 'Hall tickets are out', priority: 'normal'
      }, { token: admin });
      expect(updated.status).toBe(200);

      const removed = await api.delete(`/api/admin/announcements/${id}`, { token: admin });
      expect(removed.status).toBe(200);
      expect(firebase.__read('announcements', id)).toBeUndefined();
    });

    test('pinned and the author survive a round trip through the list', async () => {
      await create();
      const [item] = await parityService.getAnnouncements();
      expect(item).toMatchObject({ title: 'Exam notice', pinned: true, created_by: 'Admin One' });
    });

    test('an empty live collection is empty, not filled with sample announcements', async () => {
      expect(await parityService.getAnnouncements()).toEqual([]);
    });

    test('stats report the real announcement count, not the 25-row list cap', async () => {
      for (let i = 0; i < 30; i += 1) {
        firebase.__seed('announcements', `a${i}`, { title: `A${i}`, content: 'x', created_at: `2025-01-${String(i % 28 + 1).padStart(2, '0')}T00:00:00.000Z` });
      }
      const res = await api.get('/api/admin/stats', { token: admin });

      expect(res.status).toBe(200);
      expect(res.body.data.totalAnnouncements).toBe(30);
      expect(res.body.data.totalUsers).toBe(1);
    });
  });

  describe('student snapshot', () => {
    const student = { ...USERS.student, semester: '5' };

    beforeEach(() => firebase.__seed('users', 'STU1', { ...student }));

    test('events are the upcoming ones, not the 8 oldest', async () => {
      for (let i = 0; i < 10; i += 1) {
        firebase.__seed('events', `old${i}`, { title: `Old ${i}`, event_date: isoDay(-30 + i), is_active: true });
      }
      firebase.__seed('events', 'soon', { title: 'Upcoming fest', event_date: isoDay(5), is_active: true });

      const snapshot = await parityService.buildSnapshot(student);

      expect(snapshot.student.events.map((event) => event.title)).toEqual(['Upcoming fest']);
    });

    test('the timetable runs Monday to Friday, not alphabetically', async () => {
      const slot = (id, day, start) => firebase.__seed('timetable', id, {
        department: 'CSE', year: 3, section: 'A', day_of_week: day, start_time: start, end_time: '10:00', subject: id, room: '1'
      });
      slot('fri', 'Friday', '09:00');
      slot('mon2', 'Monday', '11:00');
      slot('mon1', 'Monday', '09:00');
      slot('wed', 'Wednesday', '09:00');

      const snapshot = await parityService.buildSnapshot(student);

      expect(snapshot.student.timetable.map((row) => row.subject)).toEqual(['mon1', 'mon2', 'wed', 'fri']);
    });

    test('a failed query returns no rows instead of invented attendance and marks', async () => {
      // Force the attendance read to fail.
      const original = firebase.db.collection.bind(firebase.db);
      jest.spyOn(firebase.db, 'collection').mockImplementation((name) => {
        if (name === 'attendance' || name === 'marks') throw new Error('Firestore unavailable');
        return original(name);
      });

      const snapshot = await parityService.buildSnapshot(student);
      const serialised = JSON.stringify(snapshot.student);

      expect(serialised).not.toContain('Data Structures');
      expect(snapshot.student.attendance.records).toEqual([]);
    });
  });

  describe('teacher roster', () => {
    test('a late arrival counts as attended, as it does on the web', async () => {
      firebase.__seed('users', 'TCH1', { ...USERS.teacher });
      firebase.__seed('users', 'STU1', { ...USERS.student });
      ['present', 'late', 'late', 'absent'].forEach((status, index) => {
        firebase.__seed('attendance', `att${index}`, { student_id: 'STU1', subject: 'Maths', date: `2025-02-0${index + 1}`, status });
      });

      const roster = await parityService.getTeacherStudents(USERS.teacher);
      const row = roster.find((item) => item.registration_number === 'STU1');

      expect(row.attendance_percent ?? row.attendancePercent).toBe(75);
    });
  });

  describe('admin settings', () => {
    const put = (body) => api.put('/api/admin/settings', body, { token: admin });

    test('a valid change is stored and returned', async () => {
      const res = await put({ attendanceThreshold: 80, maintenanceMode: true });

      expect(res.status).toBe(200);
      expect(firebase.__read('app_settings', 'mobile_parity').settings).toMatchObject({ attendanceThreshold: 80, maintenanceMode: true });
    });

    test.each([
      ['a non-numeric threshold', { attendanceThreshold: 'abc' }],
      ['a threshold above 100', { attendanceThreshold: 500 }],
      ['an unknown key', { somethingElse: 1 }],
      ['a non-boolean flag', { maintenanceMode: 'maybe' }]
    ])('%s is a 400 and nothing is stored', async (_label, body) => {
      const res = await put(body);

      expect(res.status).toBe(400);
      expect(firebase.__read('app_settings', 'mobile_parity')).toBeUndefined();
    });

    test('the attendance alert threshold follows the stored setting', async () => {
      const { currentThreshold, DEFAULT_THRESHOLD } = require('../services/attendance-alerts.service');
      expect(await currentThreshold()).toBe(DEFAULT_THRESHOLD);

      await put({ attendanceThreshold: 60 });

      expect(await currentThreshold()).toBe(60);
    });
  });
});

