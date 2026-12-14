/** @jest-environment node */

// Partial mock: delegate everything to the real firebase-data service except
// getRecord, so the snapshot F5 gate's fresh owner-doc read can be seeded
// with a server-written portal marker (real Firebase is unready here, so the
// real getRecord would return null and no marker would exist).
jest.mock('../services/firebase-data.service', () => {
  const actual = jest.requireActual('../services/firebase-data.service');
  return { ...actual, getRecord: jest.fn(actual.getRecord) };
});
const firebaseDataService = require('../services/firebase-data.service');

const parityService = require('../services/mobile-parity.service');
const {
  localPortalStore,
  normalizeSoaPortalData,
  persistPortalDataForUser
} = require('../services/soa-data.service');

describe('mobile-parity.service', () => {
  // These suites cover the in-memory portal store. A SQL database configured in the environment
  // (CI sets DB_HOST for Postgres; a local .env may too) would switch the service to SQL storage,
  // so the variables are cleared for the run and restored afterwards.
  const SQL_ENV_KEYS = ['POSTGRES_URL', 'DATABASE_URL', 'DB_HOST'];
  let savedSqlEnv;
  beforeAll(() => {
    savedSqlEnv = Object.fromEntries(SQL_ENV_KEYS.map((key) => [key, process.env[key]]));
    SQL_ENV_KEYS.forEach((key) => { delete process.env[key]; });
  });
  afterAll(() => {
    SQL_ENV_KEYS.forEach((key) => {
      if (savedSqlEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedSqlEnv[key];
    });
  });

  beforeEach(() => {
    localPortalStore.clear();
  });

  test('buildSnapshot reuses stored portal attendance, marks, and timetable for student parity', async () => {
    const user = {
      id: 'STU20990101',
      registration_number: 'STU20990101',
      name: 'Native Snapshot Student',
      email: 'snapshot.student@iter.edu',
      role: 'student',
      department: 'CSE',
      year: 3,
      section: 'A',
      semester: '5'
    };

    const normalized = normalizeSoaPortalData({
      profile: {
        name: user.name,
        registration_number: user.registration_number,
        department: user.department,
        semester: user.semester
      },
      attendance: [
        {
          subject: 'Android Migration Studio',
          subject_code: 'CSE777',
          attended: 19,
          total: 20,
          percentage: '95%'
        }
      ],
      marks: [
        {
          subject: 'Android Migration Studio',
          subject_code: 'CSE777',
          marks: 48,
          total_marks: 50,
          exam_type: 'sessional',
          grade: 'O'
        }
      ],
      timetable: [
        {
          day: 'Friday',
          time_slot: '14:00-15:00',
          subject: 'Android Migration Studio',
          teacher: 'Prof. Native',
          room: 'C-401'
        }
      ],
      dataSource: 'firebase_mobile_snapshot_test'
    });

    await persistPortalDataForUser({
      userId: user.id,
      registrationNumber: user.registration_number,
      normalizedData: normalized,
      isVerified: true,
      portalConnected: true
    });

    // F5 gate: the owner's users doc carries the server-written portal
    // marker (written by the portal import persist in prod). Seed the fresh
    // gate read to return it once; the in-memory snapshot's registration
    // numbers include the same value, so the snapshot tier is accepted.
    firebaseDataService.getRecord.mockImplementationOnce(async (collection, id) => (
      collection === 'users' && id === user.id
        ? { id: user.id, portalRegistrationNumber: user.registration_number }
        : null
    ));

    const snapshot = await parityService.buildSnapshot(user);

    expect(snapshot.user.registration_number).toBe('STU20990101');
    expect(snapshot.portal).toMatchObject({
      connected: true,
      verified: true,
      dataSource: 'firebase_mobile_snapshot_test'
    });
    expect(snapshot.navigation.some((item) => item.route === 'studentAi')).toBe(true);
    expect(snapshot.student.attendance.summary[0]).toMatchObject({
      subject: 'Android Migration Studio',
      percentage: 95
    });
    expect(snapshot.student.marks.summary[0].subject).toBe('Android Migration Studio');
    expect(snapshot.student.timetable[0].subject).toBe('Android Migration Studio');
    expect(Array.isArray(snapshot.shared.fileHub)).toBe(true);
  });
});
