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
const { createAppSessionToken } = require('../utils/app-session');
const { initializeSocket } = require('../socket/socket');

describe('improve: socket Firebase auth via session guard', () => {
  let authMiddlewareFn;
  let connectionHandler;
  let originalAllowDemoAuth;

  beforeAll(() => {
    originalAllowDemoAuth = process.env.ALLOW_LOCAL_DEMO_AUTH;
    // Keep the demo-token branch out of these tests so the Firebase branch runs.
    process.env.ALLOW_LOCAL_DEMO_AUTH = 'false';

    const fakeIo = {
      use: jest.fn((fn) => { authMiddlewareFn = fn; }),
      on: jest.fn((event, fn) => { if (event === 'connection') connectionHandler = fn; }),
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
    expect(connectionHandler).toBeInstanceOf(Function);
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

  async function runAuthHandshake(handshake) {
    const socket = { handshake };
    const next = jest.fn();
    await authMiddlewareFn(socket, next);
    return { socket, next };
  }

  function expectAuthRequired(next, socket) {
    expect(next).toHaveBeenCalledTimes(1);
    const error = next.mock.calls[0][0];
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Authentication required');
    expect(socket.userId).toBeUndefined();
    expect(socket.userRole).toBeUndefined();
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

  // --- Handshake token shape: auth-only, string, size-capped ---------------

  test('handshake without auth object is rejected without throwing or verifying', async () => {
    firebase.auth.verifyIdToken.mockResolvedValue(decodedFor());

    const first = await runAuthHandshake({});
    expectAuthRequired(first.next, first.socket);

    const second = await runAuthHandshake({ auth: 'not-an-object' });
    expectAuthRequired(second.next, second.socket);

    expect(firebase.auth.verifyIdToken).not.toHaveBeenCalled();
  });

  test('a token supplied only via handshake.query is ignored (never verified)', async () => {
    firebase.auth.verifyIdToken.mockResolvedValue(decodedFor());

    const { socket, next } = await runAuthHandshake({ auth: {}, query: { token: 'firebase-token' } });

    expectAuthRequired(next, socket);
    expect(firebase.auth.verifyIdToken).not.toHaveBeenCalled();
  });

  test('handshake.auth token wins when a different query token is also present', async () => {
    seedLiveUser();
    firebase.auth.verifyIdToken.mockResolvedValue(decodedFor());

    const { socket, next } = await runAuthHandshake({
      auth: { token: 'firebase-token' },
      query: { token: 'query-garbage' }
    });

    expectAllowed(next);
    expect(firebase.auth.verifyIdToken).toHaveBeenCalledTimes(1);
    expect(firebase.auth.verifyIdToken).toHaveBeenCalledWith('firebase-token');
    expect(socket.userId).toBe('STU1');
  });

  test('non-string tokens are rejected before any verification', async () => {
    firebase.auth.verifyIdToken.mockResolvedValue(decodedFor());

    for (const token of [{ evil: true }, ['a', 'b'], 42, null]) {
      const { socket, next } = await runAuth(token);
      expectAuthRequired(next, socket);
    }
    expect(firebase.auth.verifyIdToken).not.toHaveBeenCalled();
  });

  test('oversized token is rejected before any verification', async () => {
    firebase.auth.verifyIdToken.mockResolvedValue(decodedFor());

    const { socket, next } = await runAuth('x'.repeat(9000));

    expectAuthRequired(next, socket);
    expect(firebase.auth.verifyIdToken).not.toHaveBeenCalled();
  });

  // --- Demo token gate parity (same env gate as the REST middleware) -------

  test('demo token: allowed outside production with ALLOW_LOCAL_DEMO_AUTH, incl. year/section', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    process.env.ALLOW_LOCAL_DEMO_AUTH = 'true';
    try {
      const { socket, next } = await runAuth(`demo-local-STU20250001-${Date.now()}`);

      expectAllowed(next);
      expect(socket.userId).toBe('STU20250001');
      expect(socket.userRole).toBe('student');
      expect(socket.userDepartment).toBe('CSE');
      // Parity fix: the other branches set these; without them a demo
      // student could never join their own class room.
      expect(socket.userYear).toBe(2);
      expect(socket.userSection).toBe('A');
      expect(firebase.auth.verifyIdToken).not.toHaveBeenCalled();
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      process.env.ALLOW_LOCAL_DEMO_AUTH = 'false';
    }
  });

  test('demo token: rejected in production even when ALLOW_LOCAL_DEMO_AUTH=true', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_LOCAL_DEMO_AUTH = 'true';
    firebase.auth.verifyIdToken.mockRejectedValue(new Error('bad token'));
    try {
      const token = `demo-local-STU20250001-${Date.now()}`;
      const { socket, next } = await runAuth(token);

      // Falls through to Firebase verification and is rejected there; the
      // unsigned demo shortcut must not authenticate anyone in production.
      expect(firebase.auth.verifyIdToken).toHaveBeenCalledWith(token);
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0].message).toBe('Invalid token');
      expect(socket.userId).toBeUndefined();
      expect(socket.userRole).toBeUndefined();
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      process.env.ALLOW_LOCAL_DEMO_AUTH = 'false';
    }
  });

  test('demo token: rejected outside production when ALLOW_LOCAL_DEMO_AUTH is not true', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    process.env.ALLOW_LOCAL_DEMO_AUTH = 'false';
    firebase.auth.verifyIdToken.mockRejectedValue(new Error('bad token'));
    try {
      const { socket, next } = await runAuth(`demo-local-STU20250001-${Date.now()}`);

      expect(next.mock.calls[0][0].message).toBe('Invalid token');
      expect(socket.userId).toBeUndefined();
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      process.env.ALLOW_LOCAL_DEMO_AUTH = 'false';
    }
  });

  // --- App-session branch parity (live record wins; revocation denied) -----

  test('app-session: socket fields come from the live record, not the token claims', async () => {
    seedLiveUser({ role: 'student', department: 'ECE', year: 3, section: 'B', name: 'Live Name' });
    const token = createAppSessionToken({
      id: 'STU1',
      registration_number: 'STU1',
      role: 'admin',
      name: 'Stale Admin',
      department: 'CSE',
      year: 1,
      section: 'Z'
    });

    const { socket, next } = await runAuth(token);

    expectAllowed(next);
    expect(socket.userId).toBe('STU1');
    expect(socket.userRole).toBe('student');
    expect(socket.userName).toBe('Live Name');
    expect(socket.userDepartment).toBe('ECE');
    expect(socket.userYear).toBe(3);
    expect(socket.userSection).toBe('B');
    expect(firebase.auth.verifyIdToken).not.toHaveBeenCalled();
  });

  test('app-session: a token issued before sessions_revoked_at is rejected', async () => {
    seedLiveUser({ sessions_revoked_at: new Date(Date.now() + 60_000).toISOString() });
    const token = createAppSessionToken({
      id: 'STU1',
      registration_number: 'STU1',
      role: 'student',
      name: 'Stale Name'
    });

    const { socket, next } = await runAuth(token);

    expectRejected(next, socket);
  });

  // --- Connection: auto rooms, join:department guards, packet guard -------
  // These drive the real connection handler with a fake socket whose fields
  // mirror what the auth middleware above would have set from the verdict.

  describe('connection rooms + packet guard', () => {
    let logSpy;
    let socketSeq = 0;

    beforeEach(() => {
      logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      logSpy.mockRestore();
    });

    function makeSocket(overrides = {}) {
      socketSeq += 1;
      const handlers = {};
      const socket = {
        id: `conn-sock-${socketSeq}`,
        userId: 'STU1',
        userRole: 'student',
        userName: 'Test User',
        userDepartment: 'CSE',
        userYear: 2,
        userSection: 'A',
        ...overrides,
        handlers,
        join: jest.fn(),
        leave: jest.fn(),
        emit: jest.fn(),
        to: jest.fn(() => ({ emit: jest.fn() })),
        on: (event, fn) => { handlers[event] = fn; },
        use: jest.fn()
      };
      socket.use.mockImplementation((fn) => { socket.packetMiddleware = fn; });
      return socket;
    }

    function connect(overrides) {
      const socket = makeSocket(overrides);
      connectionHandler(socket);
      return socket;
    }

    function runPacket(socket, packet) {
      const next = jest.fn();
      socket.packetMiddleware(packet, next);
      return next;
    }

    // Dispatch through the packet guard first, like a real packet; returns
    // false when the guard dropped it (handler never ran).
    async function dispatch(socket, event, payload) {
      const next = runPacket(socket, [event, payload]);
      if (next.mock.calls.length === 0) return false;
      await socket.handlers[event](payload);
      return true;
    }

    function joinedRooms(socket) {
      return socket.join.mock.calls.map(([room]) => room);
    }

    function classRooms(socket) {
      return joinedRooms(socket).filter((room) => room.startsWith('class:'));
    }

    test('connection auto-joins the user and role rooms from authenticated fields', () => {
      const socket = connect({ userRole: 'teacher' });

      expect(joinedRooms(socket)).toEqual(['user:STU1', 'role:teacher']);
      expect(socket.packetMiddleware).toBeInstanceOf(Function);
      expect(socket.handlers['join:department']).toBeInstanceOf(Function);
      expect(socket.handlers.send_message).toBeInstanceOf(Function);
    });

    test('student joins own department and own class under canonical record values', async () => {
      const socket = connect();
      socket.join.mockClear();

      // Client-supplied renderings (string year, lowercase section) must not
      // leak into the room name; the server emits to class:CSE-2A.
      const delivered = await dispatch(socket, 'join:department', {
        department: 'CSE', year: '2', section: 'a'
      });

      expect(delivered).toBe(true);
      expect(joinedRooms(socket)).toEqual(['dept:CSE', 'class:CSE-2A']);
    });

    test('student cannot join another department room', async () => {
      const socket = connect();
      socket.join.mockClear();

      await dispatch(socket, 'join:department', { department: 'ECE', year: 2, section: 'A' });

      expect(joinedRooms(socket)).toEqual([]);
    });

    test('student cannot join a different class in their own department', async () => {
      const socket = connect();
      socket.join.mockClear();

      await dispatch(socket, 'join:department', { department: 'CSE', year: 3, section: 'A' });
      await dispatch(socket, 'join:department', { department: 'CSE', year: 2, section: 'B' });

      expect(joinedRooms(socket)).toEqual(['dept:CSE', 'dept:CSE']);
      expect(classRooms(socket)).toEqual([]);
    });

    test('a user with no department on record cannot join any department room', async () => {
      const socket = connect({ userDepartment: null });
      socket.join.mockClear();

      await dispatch(socket, 'join:department', { department: 'CSE', year: 2, section: 'A' });

      expect(joinedRooms(socket)).toEqual([]);
    });

    test('type-trick class payloads never join a class room (and never throw)', async () => {
      const socket = connect({ userYear: null, userSection: null });
      socket.join.mockClear();

      const payloads = [
        // The old String(null)/String('') coercion joined class:CSE-null here.
        { department: 'CSE', year: 'null', section: '' },
        { department: 'CSE', year: { toString: () => '2' }, section: ['A'] },
        { department: 'CSE', year: 2, section: { toString: () => 'A' } },
        { department: 'CSE', year: [2], section: 'A' },
        { department: 'CSE', year: '2', section: 'A;DROP' },
        { department: 'CSE', year: 99, section: 'A' },
        { department: 'CSE', year: 2.5, section: 'A' }
      ];
      for (const payload of payloads) {
        await expect(dispatch(socket, 'join:department', payload)).resolves.toBe(true);
      }

      expect(classRooms(socket)).toEqual([]);
    });

    test('malformed join payloads are ignored without throwing', async () => {
      const socket = connect();
      socket.join.mockClear();

      const payloads = [
        null, undefined, 'CSE', 42, [],
        {},
        { department: '' },
        { department: 123 },
        { department: ['CSE'] },
        { department: ' CSE' },
        { department: 'CSE\nECE' }
      ];
      for (const payload of payloads) {
        await expect(dispatch(socket, 'join:department', payload)).resolves.toBe(true);
      }

      expect(joinedRooms(socket)).toEqual([]);
    });

    test('teacher joins any class in own department but no other department', async () => {
      const socket = connect({ userRole: 'teacher', userYear: null, userSection: null });
      socket.join.mockClear();

      await dispatch(socket, 'join:department', { department: 'CSE', year: 4, section: 'C' });
      await dispatch(socket, 'join:department', { department: 'ECE', year: 4, section: 'C' });

      expect(joinedRooms(socket)).toEqual(['dept:CSE', 'class:CSE-4C']);
    });

    test('admin joins any department and any class', async () => {
      const socket = connect({
        userRole: 'admin', userDepartment: 'Administration', userYear: null, userSection: null
      });
      socket.join.mockClear();

      await dispatch(socket, 'join:department', { department: 'ECE', year: '3', section: 'B' });

      expect(joinedRooms(socket)).toEqual(['dept:ECE', 'class:ECE-3B']);
    });

    test('oversized department names are rejected even for admins', async () => {
      const socket = connect({ userRole: 'admin', userDepartment: 'Administration' });
      socket.join.mockClear();

      await dispatch(socket, 'join:department', { department: 'A'.repeat(100), year: 1, section: 'A' });

      expect(joinedRooms(socket)).toEqual([]);
    });

    test('unknown roles are confined to their own class (not treated as staff)', async () => {
      const socket = connect({ userRole: 'moderator' });
      socket.join.mockClear();

      await dispatch(socket, 'join:department', { department: 'CSE', year: 3, section: 'A' });
      await dispatch(socket, 'join:department', { department: 'CSE', year: 2, section: 'A' });

      expect(classRooms(socket)).toEqual(['class:CSE-2A']);
    });

    test('ping still answers pong, and disconnect handling does not throw', async () => {
      const socket = connect();

      await dispatch(socket, 'ping', undefined);
      expect(socket.emit).toHaveBeenCalledWith('pong');

      expect(() => socket.handlers.disconnect()).not.toThrow();
    });

    test('packet guard drops send_message packets beyond 30/min per socket', () => {
      const socket = connect();

      for (let i = 0; i < 30; i += 1) {
        const next = runPacket(socket, ['send_message', { groupId: 'g1', message: 'hi' }]);
        expect(next).toHaveBeenCalledTimes(1);
        expect(next.mock.calls[0]).toHaveLength(0);
      }
      const dropped = runPacket(socket, ['send_message', { groupId: 'g1', message: 'hi' }]);
      expect(dropped).not.toHaveBeenCalled();
    });

    test('packet guard drops join_chat packets beyond 15/min per socket', () => {
      const socket = connect();

      for (let i = 0; i < 15; i += 1) {
        expect(runPacket(socket, ['join_chat', { groupId: 'g1' }])).toHaveBeenCalledTimes(1);
      }
      expect(runPacket(socket, ['join_chat', { groupId: 'g1' }])).not.toHaveBeenCalled();
    });

    test('packet guard drops oversized chat payloads but allows normal ones', () => {
      const socket = connect();

      const huge = runPacket(socket, ['send_message', { groupId: 'g1', message: 'x'.repeat(300_000) }]);
      expect(huge).not.toHaveBeenCalled();

      const hugeEdit = runPacket(socket, ['edit_message', { messageId: 'm1', newMessage: 'x'.repeat(300_000) }]);
      expect(hugeEdit).not.toHaveBeenCalled();

      const normal = runPacket(socket, ['send_message', { groupId: 'g1', message: 'hello' }]);
      expect(normal).toHaveBeenCalledTimes(1);
    });

    test('packet guard gates typing_stop to the joined group, like typing_start', async () => {
      firebase.__seed('users', 'STU1', { id: 'STU1', name: 'Live Name', role: 'student' });
      firebase.__seed('study_group_members', 'm1', { group_id: 'g1', user_id: 'STU1' });
      const socket = connect();
      socket.to.mockClear();

      // Never joined any group: dropped (the chat handler alone would have
      // happily emitted user_stopped_typing into the arbitrary group room).
      expect(runPacket(socket, ['typing_stop', { groupId: 'g1' }])).not.toHaveBeenCalled();
      expect(await dispatch(socket, 'typing_stop', { groupId: 'g1' })).toBe(false);
      expect(socket.to).not.toHaveBeenCalled();

      await dispatch(socket, 'join_chat', { groupId: 'g1' });

      // Joined a different group than the packet claims: still dropped.
      expect(runPacket(socket, ['typing_stop', { groupId: 'g2' }])).not.toHaveBeenCalled();
      expect(runPacket(socket, ['typing_stop', null])).not.toHaveBeenCalled();

      // The joined group passes the guard.
      expect(runPacket(socket, ['typing_stop', { groupId: 'g1' }])).toHaveBeenCalledTimes(1);
    });
  });
});
