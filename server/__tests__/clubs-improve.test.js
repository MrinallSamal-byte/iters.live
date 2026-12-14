/** @jest-environment node */

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const clubsRouter = require('../routes/clubs.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

// S1/S2 from page-student-clubs.md: join/leave must maintain the stored
// member_count (transition only, floored at 0), and toClubItem must pass
// icon/established through instead of dropping them.
describe('clubs member_count + icon passthrough', () => {
  let api;
  let student;

  beforeAll(() => {
    api = startHarness('/api/clubs', clubsRouter);
    student = tokenFor(USERS.student);
  });

  afterAll(() => api.close());

  beforeEach(() => {
    firebase.__reset();
    guard.clearLiveUserCache();
    firebase.__seed('users', 'STU1', { ...USERS.student });
    firebase.__seed('clubs', 'robotics', {
      name: 'Robotics', category: 'technical', is_active: true,
      member_count: 10, icon: 'bot-icon', established_year: 2019
    });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  function clubIn(res) {
    return res.body.data.find((club) => club.id === 'robotics');
  }

  // Fail exactly one clubs counter write (merged doc carrying the given
  // member_count) at the fake-Firestore layer, so the membership write
  // lands but the counter update rejects -- the M2 failure mode. The
  // baseline-capture write carries the pre-op count, so it does not fire.
  function failCounterWriteOnce(targetCount) {
    const original = firebase.db.collection;
    let fired = false;
    firebase.db.collection = (name) => {
      const collection = original(name);
      if (name !== 'clubs') return collection;
      const originalDoc = collection.doc;
      collection.doc = (id) => {
        const ref = originalDoc(id);
        const originalSet = ref.set;
        ref.set = async (data, options) => {
          if (!fired && data && data.member_count === targetCount) {
            fired = true;
            throw new Error('simulated counter write failure');
          }
          return originalSet(data, options);
        };
        return ref;
      };
      return collection;
    };
    return () => { firebase.db.collection = original; };
  }

  function seedStudent2() {
    firebase.__seed('users', 'STU2', { ...USERS.student2 });
    return tokenFor(USERS.student2);
  }

  test('join increments the stored count once; a repeat join does not double-count', async () => {
    const first = await api.post('/api/clubs/robotics/join', {}, { token: student });
    expect(first.status).toBe(200);
    expect(clubIn(first).members).toBe(11);
    expect(clubIn(first).joined).toBe(true);
    expect(firebase.__read('clubs', 'robotics')).toMatchObject({ member_count: 11, members: 11 });

    const second = await api.post('/api/clubs/robotics/join', {}, { token: student });
    expect(second.status).toBe(200);
    expect(clubIn(second).members).toBe(11);
    expect(firebase.__read('clubs', 'robotics').member_count).toBe(11);
  });

  test('leave decrements, and leaving again (not a member) does not decrement twice', async () => {
    await api.post('/api/clubs/robotics/join', {}, { token: student });
    const left = await api.post('/api/clubs/robotics/leave', {}, { token: student });
    expect(left.status).toBe(200);
    expect(clubIn(left).members).toBe(10);
    expect(firebase.__read('clubs', 'robotics').member_count).toBe(10);

    const again = await api.post('/api/clubs/robotics/leave', {}, { token: student });
    expect(again.status).toBe(200);
    expect(clubIn(again).members).toBe(10);
    expect(firebase.__read('clubs', 'robotics').member_count).toBe(10);
  });

  test('leave floors the count at 0', async () => {
    firebase.__seed('clubs', 'empty-club', {
      name: 'Empty Club', category: 'technical', is_active: true, member_count: 0
    });
    firebase.__seed('club_memberships', 'STU1_empty-club', {
      user_id: 'STU1', club_id: 'empty-club', is_active: true
    });

    const res = await api.post('/api/clubs/empty-club/leave', {}, { token: student });
    expect(res.status).toBe(200);
    expect(res.body.data.find((club) => club.id === 'empty-club').members).toBe(0);
    expect(firebase.__read('clubs', 'empty-club').member_count).toBe(0);
  });

  test('re-joining after leaving increments again', async () => {
    await api.post('/api/clubs/robotics/join', {}, { token: student });
    await api.post('/api/clubs/robotics/leave', {}, { token: student });
    const rejoined = await api.post('/api/clubs/robotics/join', {}, { token: student });
    expect(clubIn(rejoined).members).toBe(11);
    expect(firebase.__read('clubs', 'robotics').member_count).toBe(11);
  });

  test('icon and established pass through from the stored club record', async () => {
    const res = await api.get('/api/clubs', { token: student });
    expect(res.status).toBe(200);
    const club = clubIn(res);
    expect(club.icon).toBe('bot-icon');
    expect(club.established).toBe(2019);
  });

  test('a club stored with established/icon spellings passes those through too, and missing icon is null', async () => {
    firebase.__seed('clubs', 'photo-club', {
      name: 'Photo Club', category: 'hobby', is_active: true, member_count: 3, established: '2021'
    });
    const res = await api.get('/api/clubs', { token: student });
    const club = res.body.data.find((item) => item.id === 'photo-club');
    expect(club.established).toBe('2021');
    expect(club.icon).toBeNull();
  });

  test('a failed counter write on join heals on the idempotent retry to the membership truth', async () => {
    const restore = failCounterWriteOnce(11);
    let failed;
    try {
      failed = await api.post('/api/clubs/robotics/join', {}, { token: student });
    } finally {
      restore();
    }
    // Membership landed, counter did not: the error surfaces, count stays 10.
    expect(failed.status).toBe(500);
    expect(firebase.__read('club_memberships', 'STU1_robotics')).toMatchObject({ is_active: true });
    expect(firebase.__read('clubs', 'robotics').member_count).toBe(10);

    // Retry sees wasActive (delta 0 under the old code) but recompute heals.
    const retry = await api.post('/api/clubs/robotics/join', {}, { token: student });
    expect(retry.status).toBe(200);
    expect(clubIn(retry).members).toBe(11);
    expect(firebase.__read('clubs', 'robotics')).toMatchObject({ member_count: 11, members: 11 });
  });

  test('a failed counter write on leave heals on the next leave to the membership truth', async () => {
    await api.post('/api/clubs/robotics/join', {}, { token: student });
    expect(firebase.__read('clubs', 'robotics').member_count).toBe(11);

    const restore = failCounterWriteOnce(10);
    let failed;
    try {
      failed = await api.post('/api/clubs/robotics/leave', {}, { token: student });
    } finally {
      restore();
    }
    expect(failed.status).toBe(500);
    expect(firebase.__read('club_memberships', 'STU1_robotics').is_active).toBe(false);
    expect(firebase.__read('clubs', 'robotics').member_count).toBe(11);

    const retry = await api.post('/api/clubs/robotics/leave', {}, { token: student });
    expect(retry.status).toBe(200);
    expect(clubIn(retry).members).toBe(10);
    expect(firebase.__read('clubs', 'robotics')).toMatchObject({ member_count: 10, members: 10 });
  });

  test('sequential joins by two users count exactly, with no lost update', async () => {
    const student2 = seedStudent2();

    const first = await api.post('/api/clubs/robotics/join', {}, { token: student });
    expect(clubIn(first).members).toBe(11);

    const second = await api.post('/api/clubs/robotics/join', {}, { token: student2 });
    expect(second.status).toBe(200);
    expect(clubIn(second).members).toBe(12);
    expect(firebase.__read('clubs', 'robotics')).toMatchObject({ member_count: 12, members: 12 });

    const repeat = await api.post('/api/clubs/robotics/join', {}, { token: student2 });
    expect(clubIn(repeat).members).toBe(12);
    expect(firebase.__read('clubs', 'robotics').member_count).toBe(12);

    const left = await api.post('/api/clubs/robotics/leave', {}, { token: student });
    expect(clubIn(left).members).toBe(11);
    const active = firebase.__all('club_memberships')
      .filter((row) => row.club_id === 'robotics' && row.is_active !== false);
    expect(active).toHaveLength(1);
    // Stored counter == seeded baseline (10) + active membership rows (1).
    expect(firebase.__read('clubs', 'robotics').member_count).toBe(10 + active.length);
  });

  test('a counter that drifted before this code healed to the pure membership count', async () => {
    // Rows exist, so they are authoritative: a stale stored count (the
    // old delta code losing a counter write) heals on the next change,
    // even an idempotent repeat join by an existing member.
    firebase.__seed('clubs', 'drift-club', {
      name: 'Drift Club', category: 'technical', is_active: true, member_count: 99
    });
    firebase.__seed('club_memberships', 'STU1_drift-club', {
      user_id: 'STU1', club_id: 'drift-club', is_active: true
    });
    firebase.__seed('club_memberships', 'OTHER1_drift-club', {
      user_id: 'OTHER1', club_id: 'drift-club', is_active: true
    });

    const res = await api.post('/api/clubs/drift-club/join', {}, { token: student });
    expect(res.status).toBe(200);
    expect(res.body.data.find((club) => club.id === 'drift-club').members).toBe(2);
    expect(firebase.__read('clubs', 'drift-club')).toMatchObject({ member_count: 2, members: 2 });
  });
});
