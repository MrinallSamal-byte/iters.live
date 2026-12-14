/** @jest-environment node */

/**
 * Firebase-unready guards from the firebase sweep (F1, F3, F4, F5, F6, F11, F17).
 *
 * When the Admin SDK is uninitialized, `firebase-data.service` reads return
 * []/null/0 and writes throw. The guards added for the sweep must turn those
 * writes (and the direct-db read in F1) into an honest 503 — never a 500 from
 * the stub error, and never a false 200 `success:true` (F17's old behaviour).
 *
 * Pattern follows `non-firebase-fallback.test.js` (`isFirebaseAdminReady:false`
 * plus a throwing db proxy, app-session tokens from `test-utils/fixtures`),
 * with two adaptations needed to cover ready *and* unready in one file:
 *
 * 1. `jest.mock` is hoisted and one-per-module-per-file, so the two variants
 *    are registered per describe block with `jest.resetModules()` +
 *    `jest.doMock('../database/firebase', ...)` (`loadWorld` below). The
 *    routers destructure `isFirebaseAdminReady` at require time, so each
 *    describe must re-require them under its own mock.
 * 2. The unready db/auth proxies return a throwing *function* per property
 *    (except `then`/symbols), mirroring the production stub in
 *    `database/firebase.js`, instead of throwing on property access. Either
 *    shape passes once the flag check short-circuits first; the production
 *    shape also matches the documented `typeof db.collection === 'function'`
 *    trap. `admin: null` / `realtimeDb: null` mirror the fallback test.
 *
 * Reachability: tokens are app-session tokens (`tokenFor`). Unready, the
 * session guard's `getRecord` returns null and fail-opens with the token
 * claims (role/department included), so every handler below is reached and
 * its guard fires. A raw Firebase ID token would instead 401 in
 * `middleware/auth.js` before the handler — deliberately not used here.
 *
 * `../services/soa-data.service` is stubbed exactly as in
 * `marks.routes.test.js`: `/upload-bulk` never calls it, and this avoids
 * loading the portal/SQL service (and its real firebase import) in either
 * mode. No network is used anywhere: ready mode is the in-memory
 * `test-utils/fake-firebase`.
 */

const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

// Generated once, before any resetModules: app-session signing reads
// JWT_SECRET from the env, which the first load populates, so these tokens
// verify under every freshly required middleware instance below.
const TOKENS = {
  student: tokenFor(USERS.student),
  teacher: tokenFor(USERS.teacher)
};

function uninitializedService(label) {
  const throwErr = () => {
    throw new Error(`Firebase Admin SDK is not initialized (${label} unavailable)`);
  };
  return new Proxy({}, {
    get(target, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return throwErr;
    }
  });
}

function createUnreadyFirebase() {
  return {
    db: uninitializedService('firestore'),
    auth: uninitializedService('auth'),
    storage: uninitializedService('storage'),
    admin: null,
    realtimeDb: null,
    isFirebaseAdminReady: false,
    isRealtimeDbReady: false
  };
}

function loadWorld(ready) {
  jest.resetModules();
  jest.doMock('../database/firebase', () => (
    ready
      ? require('../test-utils/fake-firebase').createFirebaseMock()
      : createUnreadyFirebase()
  ));
  jest.doMock('../services/soa-data.service', () => ({
    getPortalSnapshotForUser: jest.fn().mockResolvedValue({ normalizedData: {} }),
    buildMarksRouteData: jest.fn(() => ({ marks: [], summary: [], cgpa: null, semesterResults: [] }))
  }));

  return {
    firebase: require('../database/firebase'),
    guard: require('../services/session-guard.service'),
    authRouter: require('../routes/auth.routes'),
    forumRouter: require('../routes/forum.routes'),
    assignmentRouter: require('../routes/assignment.routes'),
    eventRouter: require('../routes/event.routes'),
    marksRouter: require('../routes/marks.routes'),
    userRouter: require('../routes/user.routes')
  };
}

function startApis(world) {
  return {
    auth: startHarness('/api/auth', world.authRouter),
    forum: startHarness('/api/forum', world.forumRouter),
    assignments: startHarness('/api/assignments', world.assignmentRouter),
    events: startHarness('/api/events', world.eventRouter),
    marks: startHarness('/api/marks', world.marksRouter),
    users: startHarness('/api/users', world.userRouter)
  };
}

function closeApis(apis) {
  return Promise.all(Object.values(apis).map((api) => api.close()));
}

// Valid-through-validation payloads: in every handler below the 503 guard
// sits *after* input validation, so an invalid body would 400 in both modes
// and never exercise the guard.
const forumBody = () => ({
  title: 'How do BSTs work?', description: 'Explain insertion', category: 'Data Structures', tags: ['dsa']
});

const assignmentBody = () => ({
  title: 'Lab report 1',
  description: 'Write it up',
  subject: 'Physics',
  department: 'CSE',
  year: '3',
  total_marks: 20,
  deadline: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString()
});

const eventBody = () => ({
  title: 'Hack Night',
  event_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
  event_time: '18:30',
  location: 'Lab 2'
});

const marksBulkBody = () => ({
  subject: 'Maths',
  exam_type: 'Quiz 1',
  total_marks: 25,
  exam_date: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
  records: [{ student_id: 'STU1', marks_obtained: 22 }]
});

function expectGuard503(res, messagePattern) {
  expect(res.status).toBe(503);
  expect(res.body && res.body.success).toBe(false);
  expect(res.body && res.body.message).toMatch(messagePattern);
}

function silenceConsole() {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
}

describe('Firebase-unready guards return 503 (sweep F1/F3/F4/F5/F6/F11/F17)', () => {
  let apis;
  let guard;

  beforeAll(() => {
    const world = loadWorld(false);
    guard = world.guard;
    apis = startApis(world);
  });

  afterAll(() => closeApis(apis));

  beforeEach(() => {
    guard.clearLiveUserCache();
    silenceConsole();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('F1: GET /api/auth/me returns 503 (not 500) when Firebase is unready', async () => {
    const res = await apis.auth.get('/api/auth/me', { token: TOKENS.student });

    expectGuard503(res, /Current user lookup requires Firebase Admin configuration/);
  });

  test('F4: POST /api/forum/questions returns 503 (not 500) when Firebase is unready', async () => {
    const res = await apis.forum.post('/api/forum/questions', forumBody(), { token: TOKENS.student });

    expectGuard503(res, /Posting questions requires database configuration/);
  });

  test('F5: POST /api/assignments returns 503 (not 500) when Firebase is unready', async () => {
    const res = await apis.assignments.post('/api/assignments', assignmentBody(), { token: TOKENS.teacher });

    expectGuard503(res, /Assignment creation requires database configuration/);
  });

  test('F11: POST /api/events returns 503 (not 500) when Firebase is unready', async () => {
    const res = await apis.events.post('/api/events', eventBody(), { token: TOKENS.teacher });

    expectGuard503(res, /Event creation requires database configuration/);
  });

  test('F3: POST /api/events/:id/register returns 503 (not 500/404) when Firebase is unready', async () => {
    // The guard is the first statement in the handler, so even a
    // nonexistent event id must 503 rather than falling through to the
    // direct-db registration service.
    const res = await apis.events.post('/api/events/EVT1/register', {}, { token: TOKENS.student });

    expectGuard503(res, /Event registration requires database configuration/);
  });

  test('F3: DELETE /api/events/:id/register returns 503 (not 500) when Firebase is unready', async () => {
    const res = await apis.events.delete('/api/events/EVT1/register', { token: TOKENS.student });

    expectGuard503(res, /Event registration requires database configuration/);
  });

  test('F17: POST /api/marks/upload-bulk returns 503 (not a false 200 with 0 applied) when Firebase is unready', async () => {
    const res = await apis.marks.post('/api/marks/upload-bulk', marksBulkBody(), { token: TOKENS.teacher });

    expectGuard503(res, /Marks uploads require database configuration/);
  });

  test('F6: PUT /api/users/profile returns 503 (not 500) when Firebase is unready', async () => {
    const res = await apis.users.put('/api/users/profile', { name: 'Asha K' }, { token: TOKENS.student });

    expectGuard503(res, /Profile updates require database configuration/);
  });
});

describe('Firebase-ready happy paths still work (same guards, fake Firestore)', () => {
  let apis;
  let firebase;
  let guard;

  beforeAll(() => {
    const world = loadWorld(true);
    firebase = world.firebase;
    guard = world.guard;
    apis = startApis(world);
  });

  afterAll(() => closeApis(apis));

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    Object.values(USERS).forEach((user) => firebase.__seed('users', user.id, user));
    silenceConsole();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('F1: GET /api/auth/me returns 200 with the user (credentials stripped) when Firebase is ready', async () => {
    firebase.__seed('users', 'STU1', { ...USERS.student, password: 'hash', password_hash: 'legacy-hash' });

    const res = await apis.auth.get('/api/auth/me', { token: TOKENS.student });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({ id: 'STU1', name: 'Asha Student' });
    expect(res.body.data.password).toBeUndefined();
    expect(res.body.data.password_hash).toBeUndefined();
  });

  test('F4: POST /api/forum/questions returns 201 and stores the question when Firebase is ready', async () => {
    const res = await apis.forum.post('/api/forum/questions', forumBody(), { token: TOKENS.student });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    const stored = firebase.__read('forum_questions', res.body.question.id);
    expect(stored).toMatchObject({ user_id: 'STU1', title: 'How do BSTs work?', status: 'open' });
  });

  test('F5: POST /api/assignments returns 201 and stores the assignment when Firebase is ready', async () => {
    const res = await apis.assignments.post('/api/assignments', assignmentBody(), { token: TOKENS.teacher });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    const stored = firebase.__read('assignments', res.body.data.id);
    expect(stored).toMatchObject({ title: 'Lab report 1', department: 'CSE', year: 3, created_by: 'TCH1' });
  });

  test('F11: POST /api/events returns 201 and stores the event when Firebase is ready', async () => {
    const res = await apis.events.post('/api/events', eventBody(), { token: TOKENS.teacher });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    const stored = firebase.__read('events', res.body.data.id);
    expect(stored).toMatchObject({ title: 'Hack Night', registration_count: 0, created_by: 'TCH1' });
  });

  test('F3: POST then DELETE /api/events/:id/register work (200, counter exact) when Firebase is ready', async () => {
    const created = await apis.events.post('/api/events', eventBody(), { token: TOKENS.teacher });
    expect(created.status).toBe(201);
    const eventId = created.body.data.id;

    const registered = await apis.events.post(`/api/events/${eventId}/register`, {}, { token: TOKENS.student });
    expect(registered.status).toBe(200);
    expect(registered.body.success).toBe(true);
    expect(registered.body.data.registration_count).toBe(1);

    const cancelled = await apis.events.delete(`/api/events/${eventId}/register`, { token: TOKENS.student });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.success).toBe(true);
    expect(cancelled.body.data.registration_count).toBe(0);
  });

  test('F17: POST /api/marks/upload-bulk returns 200 with marks applied when Firebase is ready', async () => {
    const res = await apis.marks.post('/api/marks/upload-bulk', marksBulkBody(), { token: TOKENS.teacher });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.marked).toBe(1);
    expect(res.body.data.rejected).toEqual([]);
    expect(firebase.__all('marks')).toHaveLength(1);
  });

  test('F6: PUT /api/users/profile returns 200 and stores the update when Firebase is ready', async () => {
    const res = await apis.users.put('/api/users/profile', { name: 'Asha K' }, { token: TOKENS.student });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(firebase.__read('users', 'STU1')).toMatchObject({ name: 'Asha K' });
  });
});
