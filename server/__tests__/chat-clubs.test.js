/** @jest-environment node */

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const firebase = require('../database/firebase');
const guard = require('../services/session-guard.service');
const ChatService = require('../services/chat.service');
const clubsRouter = require('../routes/clubs.routes');
const { startHarness } = require('../test-utils/route-harness');
const { tokenFor, USERS } = require('../test-utils/fixtures');

function fakeIo() {
  const emit = jest.fn();
  return { emit, io: { to: jest.fn(() => ({ emit })), emit } };
}

function fakeSocket(userId) {
  const handlers = {};
  const toEmit = jest.fn();
  return {
    handlers,
    toEmit,
    id: `sock-${userId}`,
    userId,
    userName: userId,
    on: (event, fn) => { handlers[event] = fn; },
    emit: jest.fn(),
    join: jest.fn(),
    leave: jest.fn(),
    to: jest.fn(() => ({ emit: toEmit }))
  };
}

describe('study group chat', () => {
  let chat;
  let broadcast;

  beforeEach(() => {
    firebase.__reset();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    broadcast = fakeIo();
    chat = new ChatService(broadcast.io);

    ['STU1', 'STU2'].forEach((id) => firebase.__seed('users', id, { id, name: id, role: 'student' }));
    firebase.__seed('study_group_members', 'm1', { group_id: 'g1', user_id: 'STU1' });
    firebase.__seed('study_group_members', 'm2', { group_id: 'g2', user_id: 'STU1' });
    firebase.__seed('chat_messages', 'msg1', { group_id: 'g1', user_id: 'STU1', message: 'hello', reactions: [] });
  });

  afterEach(() => jest.restoreAllMocks());

  describe('reactions', () => {
    test('a user who is not in the group cannot react to its messages', async () => {
      await expect(chat.addReaction({ messageId: 'msg1', userId: 'STU2', emoji: '👍' })).rejects.toThrow('Not a member');
      expect(firebase.__read('chat_messages', 'msg1').reactions).toEqual([]);
    });

    test('reacting twice with the same emoji toggles it off instead of stacking copies', async () => {
      await chat.addReaction({ messageId: 'msg1', userId: 'STU1', emoji: '👍' });
      expect(firebase.__read('chat_messages', 'msg1').reactions).toHaveLength(1);

      await chat.addReaction({ messageId: 'msg1', userId: 'STU1', emoji: '👍' });
      expect(firebase.__read('chat_messages', 'msg1').reactions).toHaveLength(0);
      expect(broadcast.io.to).toHaveBeenCalledWith('group_g1');
      expect(broadcast.emit).toHaveBeenLastCalledWith('reaction_removed', expect.objectContaining({ emoji: '👍' }));
    });

    test.each([[''], ['x'.repeat(40)], [{ a: 1 }], [undefined]])('rejects a bad emoji (%p)', async (emoji) => {
      await expect(chat.addReaction({ messageId: 'msg1', userId: 'STU1', emoji })).rejects.toThrow('Invalid reaction');
    });
  });

  describe('socket events', () => {
    test('typing indicators are ignored from a socket that never joined the group', () => {
      const socket = fakeSocket('STU2');
      chat.initializeChatSockets(socket);

      socket.handlers.typing_start({ groupId: 'g1' });

      expect(socket.to).not.toHaveBeenCalled();
    });

    test('typing indicators work for a member who joined, and a null payload does not throw', async () => {
      const socket = fakeSocket('STU1');
      chat.initializeChatSockets(socket);
      await socket.handlers.join_chat({ groupId: 'g1' });

      socket.handlers.typing_start({ groupId: 'g1' });
      expect(socket.to).toHaveBeenCalledWith('group_g1');

      expect(() => socket.handlers.typing_start(null)).not.toThrow();
    });

    test('joining a second group leaves the first one', async () => {
      const socket = fakeSocket('STU1');
      chat.initializeChatSockets(socket);

      await socket.handlers.join_chat({ groupId: 'g1' });
      await socket.handlers.join_chat({ groupId: 'g2' });

      expect(socket.leave).toHaveBeenCalledWith('group_g1');
      expect(socket.join).toHaveBeenLastCalledWith('group_g2');
      expect(chat.activeUsers.get(socket.id).groupId).toBe('g2');
    });
  });
});

describe('clubs', () => {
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
    firebase.__seed('clubs', 'robotics', { name: 'Robotics', category: 'technical', is_active: true });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  test('joining a real club stores the membership', async () => {
    const res = await api.post('/api/clubs/robotics/join', {}, { token: student });

    expect(res.status).toBe(200);
    expect(firebase.__read('club_memberships', 'STU1_robotics')).toMatchObject({ user_id: 'STU1', club_id: 'robotics', is_active: true });
    expect(res.body.data.find((club) => club.id === 'robotics').joined).toBe(true);
  });

  test('leaving deactivates the membership', async () => {
    await api.post('/api/clubs/robotics/join', {}, { token: student });
    const res = await api.post('/api/clubs/robotics/leave', {}, { token: student });

    expect(res.status).toBe(200);
    expect(firebase.__read('club_memberships', 'STU1_robotics').is_active).toBe(false);
  });

  test('a club that does not exist is a 404, not a fake "Club joined successfully"', async () => {
    const res = await api.post('/api/clubs/no-such-club/join', {}, { token: student });

    expect(res.status).toBe(404);
    expect(firebase.__all('club_memberships')).toHaveLength(0);
  });

  test('an id that cannot be a document id is a 400', async () => {
    const res = await api.post('/api/clubs/a%2Fb/join', {}, { token: student });

    expect(res.status).toBe(400);
  });
});
