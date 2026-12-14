/** @jest-environment node */

// Phase 2: the Firebase-token branch of the Socket.IO auth middleware must
// route through evaluateSession (like the app-session branch and the REST
// auth middleware) instead of trusting the stale role claim in the token.
//
// Firebase auth is mocked via the fake-firebase suite pattern
// (auth.verifyIdToken is a jest.fn there). The session guard is mocked with
// jest.mock wrapping the real implementation in a jest.fn, so the socket
// wiring (arguments, rejection, fields taken from verdict.user) is assertable
// while revoked/inactive/live-merge/fail-open behaviour stays the real
// guard's, backed by the seeded fake Firestore users collection.

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());
jest.mock('../services/session-guard.service', () => {
  const actual = jest.requireActual('../services/session-guard.service');
  return { ...actual, evaluateSession: jest.fn(actual.evaluateSession) };
});

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const { initializeSocket } = require('../socket/socket');

describe('improve: socket Firebase auth via session guard', () => {
  let authMiddlewareFn;
  let originalAllowDemoAuth;

  beforeAll(() => {
    originalAllowDemoAuth = process.env.ALLOW_LOCAL_DEMO_AUTH;
    // Keep the demo-token branch out of these tests so the Firebase branch runs.
    process.env.ALLOW_LOCAL_DEMO_AUTH = 'false';

    const fakeIo = {
      use: jest.fn((fn) => { authMiddlewareFn = fn; }),
      on: jest.fn(() => {}),
      emit: jest.fn(),
      to: jest.fn(() => ({ emit: jest.fn() }))
    };
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      initializeSocket(fakeIo);
    } finally {
      logSpy.mockRestore();
    }
    expect(authMiddlewareFn).toBeInstanceOf(Function);
  });

  afterAll(() => {
    if (originalAllowDemoAuth === undefined) {
      delete process.env.ALLOW_LOCAL_DEMO_AUTH;
    } else {
      process.env.ALLOW_LOCAL_DEMO_AUTH = originalAllowDemoAuth;
    }
  });

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    // mockClear (not mockReset) so the wrapped real implementation stays in place.
    guard.evaluateSession.mockClear();
    firebase.auth.verifyIdToken.mockReset();
    process.env.ALLOW_LOCAL_DEMO_AUTH = 'false';
  });

  function decodedFor(overrides = {}) {
    return {
      uid: 'STU1',
      role: 'student',
      name: 'Stale Name',
      iat: Math.floor(Date.now() / 1000) - 3600,
      ...overrides
    };
  }

  function seedLiveUser(overrides = {}) {
    firebase.__seed('users', 'STU1', {
      id: 'STU1',
      registration_number: 'STU1',
      name: 'Live Name',
      role: 'student',
      department: 'CSE',
      year: 3,
      section: 'A',
      is_active: true,
      ...overrides
    });
  }

  async function runAuth(token) {
    const socket = { handshake: { auth: { token } } };
    const next = jest.fn();
    await authMiddlewareFn(socket, next);
    return { socket, next };
  }

  function expectRejected(next, socket) {
    expect(next).toHaveBeenCalledTimes(1);
    const error = next.mock.calls[0][0];
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Session is no longer valid');
    expect(socket.userId).toBeUndefined();
    expect(socket.userRole).toBeUndefined();
  }

  function expectAllowed(next) {
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0]).toHaveLength(0);
  }

  test('revoked: a Firebase token issued before sessions_revoked_at is rejected', async () => {
    seedLiveUser({ sessions_revoked_at: new Date(Date.now() + 60_000).toISOString() });
    const decoded = decodedFor();
    firebase.auth.verifyIdToken.mockResolvedValue(decoded);

    const { socket, next } = await runAuth('firebase-token');

    expect(firebase.auth.verifyIdToken).toHaveBeenCalledWith('firebase-token');
    expect(guard.evaluateSession).toHaveBeenCalledWith(
      { id: 'STU1', uid: 'STU1', role: 'student', name: 'Stale Name' },
      decoded
    );
    expectRejected(next, socket);
  });

  test('inactive: a Firebase token for a deactivated account is rejected', async () => {
    seedLiveUser({ is_active: false });
    const decoded = decodedFor({ role: 'teacher', name: 'Stale Teacher' });
    firebase.auth.verifyIdToken.mockResolvedValue(decoded);

    const { socket, next } = await runAuth('firebase-token');

    expect(guard.evaluateSession).toHaveBeenCalledWith(
      { id: 'STU1', uid: 'STU1', role: 'teacher', name: 'Stale Teacher' },
      decoded
    );
    expectRejected(next, socket);
  });

  test('allowed: socket fields come from the live record, not the stale token claim', async () => {
    seedLiveUser({ role: 'teacher', department: 'ECE', year: 2, section: 'B', name: 'Live Name' });
    // Stale claim says "admin"; the live record says "teacher" and must win.
    const decoded = decodedFor({ role: 'admin', name: 'Stale Admin' });
    firebase.auth.verifyIdToken.mockResolvedValue(decoded);

    const { socket, next } = await runAuth('firebase-token');

    expect(guard.evaluateSession).toHaveBeenCalledWith(
      { id: 'STU1', uid: 'STU1', role: 'admin', name: 'Stale Admin' },
      decoded
    );
    expectAllowed(next);
    expect(socket.userId).toBe('STU1');
    expect(socket.userRole).toBe('teacher');
    expect(socket.userName).toBe('Live Name');
    expect(socket.userDepartment).toBe('ECE');
    expect(socket.userYear).toBe(2);
    expect(socket.userSection).toBe('B');
  });

  test('fail-open lookup error: a datastore outage still allows the socket with token-claim defaults', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const original = firebase.db.collection;
    firebase.db.collection = () => { throw new Error('datastore down'); };

    try {
      const decoded = decodedFor({ role: 'student', name: 'Token User' });
      firebase.auth.verifyIdToken.mockResolvedValue(decoded);

      const { socket, next } = await runAuth('firebase-token');

      // evaluateSession fails open (documented in session-guard.service):
      // the cryptographically valid token passes through with the built
      // sessionUser, so legit users are not locked out by an outage.
      expectAllowed(next);
      expect(socket.userId).toBe('STU1');
      expect(socket.userRole).toBe('student');
      expect(socket.userName).toBe('Token User');
      expect(socket.userDepartment).toBeNull();
      expect(socket.userYear).toBeNull();
      expect(socket.userSection).toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('datastore down'));
    } finally {
      firebase.db.collection = original;
      warn.mockRestore();
    }
  });
});
