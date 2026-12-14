/** @jest-environment node */

/**
 * Deep credential redaction in portal.controller responses.
 *
 * formatPortalData allowlists the profile/marks/attendance sections but
 * echoes timetable/courses/results/fees/raw_api_data verbatim from scraper,
 * backup or snapshot payloads, and the Drive-backup recovery paths spread
 * the raw backup object into the response. Credential-shaped keys at any
 * depth (nested objects, arrays, case variants) must never reach the client,
 * while non-credential fields pass through field-identical.
 */

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const mockScrape = jest.fn();
const mockLoadUserBackup = jest.fn();
const mockGetDemoPortalData = jest.fn();

jest.mock('../services/portal-scraper.service', () => ({
  createScraper: () => ({ scrape: mockScrape })
}));
jest.mock('../services/googleDriveBackup.service', () => ({
  isAvailable: jest.fn(async () => true),
  loadUserBackup: mockLoadUserBackup,
  saveUserBackup: jest.fn(async () => true)
}));
jest.mock('../services/googleSheets.service', () => ({
  isAvailable: jest.fn(async () => false),
  loadUserData: jest.fn(async () => null),
  saveUserData: jest.fn(async () => true)
}));
jest.mock('../services/soa-data.service', () => ({
  normalizeSoaPortalData: jest.fn((data) => data),
  persistPortalDataForUser: jest.fn(async () => undefined),
  getPortalSnapshotForUser: jest.fn(async () => null),
  disconnectPortalForUser: jest.fn(async () => undefined),
  getDemoPortalData: mockGetDemoPortalData
}));

// Portal features are opt-in at module load; the default (disabled) instance
// serves getPortalData through formatPortalData(getDemoPortalData()).
delete process.env.PORTAL_FEATURES_ENABLED;
const controller = require('../controllers/portal.controller');

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

const POISONED_PORTAL_DATA = {
  provider: 'soa',
  profile: {
    studentName: 'Asha Student',
    registrationNumber: 'STU1',
    password: 'PROFILE-PW',
    password_hash: 'PROFILE-HASH'
  },
  timetable: [{ subject: 'Maths', password: 'TIMETABLE-PW' }],
  subjects: [{ name: 'Maths' }],
  results: [{ id: 1, session_token: 'RESULT-TOKEN' }],
  fees: { total: 100, api_secret: 'FEE-SECRET' },
  raw_api_data: {
    session: { cookie: 'COOKIE-SECRET', note: 'keep-me' },
    Password: 'RAW-PW'
  }
};

const POISONED_DRIVE_BACKUP = {
  profile: { name: 'Asha Student' },
  password: 'DRIVE-PW',
  nested: { refresh_token: 'DRIVE-RT', keep: 'yes' },
  marks: [{ subject: 'Maths', password_hash: 'DRIVE-HASH' }]
};

const DRIVE_SECRETS = ['DRIVE-PW', 'DRIVE-RT', 'DRIVE-HASH'];

function loadEnabledController() {
  // resetModules + doMock (not isolateModules): portalLogin requires the
  // scraper lazily at call time, which must resolve through the main mocked
  // registry. Only featureFlags is doMock'd here; the service mocks above
  // stay registered (a dontMock on them would let the lazy require load the
  // real scraper/backup services).
  jest.resetModules();
  jest.doMock('../config/featureFlags', () => ({
    isPortalEnabled: () => true,
    getPortalDisabledResponse: () => ({
      success: false, status: 'PORTAL_DISABLED', message: 'disabled', portalEnabled: false
    }),
    PORTAL_DISABLED_MESSAGE: 'Portal data syncing is temporarily unavailable. Please use demo data to explore all features.'
  }));
  const enabled = require('../controllers/portal.controller');
  jest.dontMock('../config/featureFlags');
  return enabled;
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe('portal.controller credential redaction', () => {
  test('getPortalData (formatPortalData echo) strips credentials from passthrough fields at any depth', async () => {
    mockGetDemoPortalData.mockReturnValue(POISONED_PORTAL_DATA);
    const res = mockRes();
    await controller.getPortalData({ user: { id: 'STU1' } }, res);

    expect(res.statusCode).toBe(200);
    const serialized = JSON.stringify(res.body.data);
    for (const secret of [
      'PROFILE-PW', 'PROFILE-HASH', 'TIMETABLE-PW', 'RESULT-TOKEN',
      'FEE-SECRET', 'COOKIE-SECRET', 'RAW-PW'
    ]) {
      expect(serialized).not.toContain(secret);
    }
    // Non-credential fields survive field-identical.
    expect(res.body.data.profile.name).toBe('Asha Student');
    expect(res.body.data.profile.registration_number).toBe('STU1');
    expect(res.body.data.timetable).toEqual([{ subject: 'Maths' }]);
    expect(res.body.data.raw_api_data.session).toEqual({ note: 'keep-me' });
    expect(res.body.data.fees).toEqual({ total: 100 });
  });

  test('recoverPortalData strips credentials from the raw Google Drive backup spread', async () => {
    const enabled = loadEnabledController();
    mockLoadUserBackup.mockResolvedValue({ ...POISONED_DRIVE_BACKUP });
    const res = mockRes();
    await enabled.recoverPortalData({
      user: { id: 'STU1', role: 'student', registration_number: 'STU1' },
      query: {},
      body: {}
    }, res);

    expect(res.statusCode).toBe(200);
    const serialized = JSON.stringify(res.body.data);
    for (const secret of DRIVE_SECRETS) {
      expect(serialized).not.toContain(secret);
    }
    expect(res.body.data.profile).toEqual({ name: 'Asha Student' });
    expect(res.body.data.nested).toEqual({ keep: 'yes' });
    expect(res.body.data.marks).toEqual([{ subject: 'Maths' }]);
  });

  test('portalLogin max-attempts fallback strips credentials from the raw Google Drive backup spread', async () => {
    const enabled = loadEnabledController();
    mockScrape.mockResolvedValue({ status: 'AUTH_FAILED', data: null, message: 'bad credentials' });
    mockLoadUserBackup.mockResolvedValue({ ...POISONED_DRIVE_BACKUP });
    const req = {
      user: { id: 'STU1', role: 'student', registration_number: 'STU1' },
      body: { password: 'portal-pw' }
    };

    const first = mockRes();
    await enabled.portalLogin(req, first);
    expect(first.statusCode).toBe(401);

    const second = mockRes();
    await enabled.portalLogin(req, second);
    expect(second.statusCode).toBe(401);

    const third = mockRes();
    await enabled.portalLogin(req, third);
    expect(third.statusCode).toBe(200);
    const serialized = JSON.stringify(third.body.data);
    for (const secret of DRIVE_SECRETS) {
      expect(serialized).not.toContain(secret);
    }
    expect(third.body.data.profile).toEqual({ name: 'Asha Student' });
    expect(third.body.data.nested).toEqual({ keep: 'yes' });
  });
});
