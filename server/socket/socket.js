const { auth } = require('../database/firebase');
const { getLocalDemoUserFromToken } = require('../services/demo-auth.service');
const { verifyAppSessionToken } = require('../utils/app-session');
const ChatService = require('../services/chat.service');
const { evaluateSession } = require('../services/session-guard.service');

let io = null;
let chatService = null;

// Handshake tokens are JWTs (app-session / Firebase) or short demo tokens;
// anything far beyond a plausible token size is rejected before any verify.
const MAX_TOKEN_LENGTH = 8192;
const MAX_DEPARTMENT_LENGTH = 64;
// Client->server packet caps for the per-socket packet guard (see
// installPacketGuard). Legit packets here are tiny (joins, typing, chat
// text + attachment refs); 256KB of serialized JSON is generous headroom
// while still bounding handler/DB work per packet well under Socket.IO's
// default 1MB transport buffer.
const MAX_PACKET_CHARS = 256 * 1024;
const PACKET_WINDOW_MS = 60_000;
const DEFAULT_PACKET_RATE_LIMIT = 120;
const PACKET_RATE_LIMITS = {
  send_message: 30,
  edit_message: 30,
  delete_message: 30,
  add_reaction: 90,
  join_chat: 15,
  typing_start: 300,
  typing_stop: 300,
  leave_chat: 60,
  'join:department': 60,
  ping: 120
};
// Roles allowed to join any class room in their own department. Any other
// role (student or unknown) is confined to its own class.
const STAFF_ROLES = new Set(['teacher', 'admin']);

function isValidDepartmentName(value) {
  return typeof value === 'string'
    && value.length >= 1
    && value.length <= MAX_DEPARTMENT_LENGTH
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function normalizeYear(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 6) {
    return String(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const year = Number(value.trim());
    return year >= 1 && year <= 6 ? String(year) : null;
  }
  return null;
}

function normalizeSection(value) {
  if (typeof value !== 'string') return null;
  const section = value.trim();
  return /^[A-Za-z0-9]{1,8}$/.test(section) ? section : null;
}

/**
 * Per-socket packet guard applied to every client->server event — including
 * the chat events ChatService registers, which have no rate/size limits of
 * their own (each send_message costs several datastore reads/writes plus a
 * room broadcast). Enforces a serialized-size cap and per-event
 * sliding-window rate limits, and mirrors typing_start's joined-group gate
 * for typing_stop (the chat handler only gates typing_start). Dropping a
 * packet means not calling next(), so it never reaches a handler. State
 * lives in this closure; the returned clearer runs on disconnect.
 */
function installPacketGuard(socket) {
  if (typeof socket.use !== 'function') return () => {};
  const hitsByEvent = new Map();

  socket.use((packet, next) => {
    try {
      const event = Array.isArray(packet) ? packet[0] : undefined;
      if (typeof event !== 'string') return next();

      let serialized;
      try {
        serialized = JSON.stringify(packet.slice(0, 2));
      } catch (_) {
        return; // unserializable payload: drop fail-closed
      }
      if (serialized && serialized.length > MAX_PACKET_CHARS) return;

      if (event === 'typing_stop') {
        const joined = chatService && chatService.activeUsers
          ? chatService.activeUsers.get(socket.id)
          : null;
        const payload = packet[1];
        const groupId = payload && typeof payload === 'object' ? payload.groupId : undefined;
        if (!joined || groupId === undefined || String(joined.groupId) !== String(groupId)) return;
      }

      const limit = PACKET_RATE_LIMITS[event] ?? DEFAULT_PACKET_RATE_LIMIT;
      const now = Date.now();
      const hits = (hitsByEvent.get(event) || []).filter((t) => now - t < PACKET_WINDOW_MS);
      if (hits.length >= limit) {
        hitsByEvent.set(event, hits);
        return;
      }
      hits.push(now);
      hitsByEvent.set(event, hits);
      return next();
    } catch (_) {
      return next();
    }
  });

  return () => hitsByEvent.clear();
}

/**
 * Initialize Socket.IO with authentication
 */
const initializeSocket = (socketIo) => {
  io = socketIo;
  chatService = new ChatService(io);

  io.use(async (socket, next) => {
    // The token is read ONLY from handshake.auth (the client sends
    // auth:{token}); a token supplied via handshake.query is deliberately
    // ignored so credentials never have to ride in URLs that proxies and
    // access logs record. A query-only token therefore fails closed below.
    const handshake = socket.handshake && typeof socket.handshake === 'object' ? socket.handshake : null;
    const handshakeAuth = handshake && handshake.auth && typeof handshake.auth === 'object'
      ? handshake.auth
      : null;
    const token = handshakeAuth ? handshakeAuth.token : undefined;

    if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH) {
      return next(new Error('Authentication required'));
    }

    let decodedSession = null;
    try {
      decodedSession = verifyAppSessionToken(token);
    } catch (_) {
      // Not an app-session token: fall through to demo/Firebase token handling.
    }

    if (decodedSession?.user) {
      // Same revocation/deactivation rules as the REST middleware.
      const verdict = await evaluateSession(decodedSession.user, decodedSession);
      if (!verdict.allowed) {
        return next(new Error('Session is no longer valid'));
      }

      const sessionUser = verdict.user;
      socket.userId = sessionUser.id || sessionUser.uid || sessionUser.registration_number;
      socket.userRole = sessionUser.role;
      socket.userName = sessionUser.name || 'User';
      socket.userDepartment = sessionUser.department || null;
      socket.userYear = sessionUser.year ?? null;
      socket.userSection = sessionUser.section || null;
      return next();
    }

    // Same demo-token gate as auth middleware
    if (
      process.env.NODE_ENV !== 'production' &&
      process.env.ALLOW_LOCAL_DEMO_AUTH === 'true'
    ) {
      try {
        const localDemoUser = getLocalDemoUserFromToken(token);
        if (localDemoUser) {
          socket.userId = localDemoUser.id || localDemoUser.registration_number;
          socket.userRole = localDemoUser.role;
          socket.userName = localDemoUser.name || 'User';
          socket.userDepartment = localDemoUser.department || null;
          // Parity with the other branches: without year/section a demo
          // student could never join their own class room.
          socket.userYear = localDemoUser.year ?? null;
          socket.userSection = localDemoUser.section || null;
          return next();
        }
      } catch (_) {
        // Continue to Firebase token verification.
      }
    }

    try {
      const decoded = await auth.verifyIdToken(token);
      // Same revocation/deactivation rules as the REST middleware and the
      // app-session branch above: re-check the live record instead of
      // trusting the stale role claim baked into the Firebase token.
      // evaluateSession fails open on lookup errors/no record (see
      // session-guard.service), so legit users are not locked out.
      const sessionUser = {
        id: decoded.uid,
        uid: decoded.uid,
        role: decoded.role || decoded.claims?.role || 'student',
        name: decoded.name || decoded.displayName || 'User'
      };
      const verdict = await evaluateSession(sessionUser, decoded);
      if (!verdict.allowed) {
        return next(new Error('Session is no longer valid'));
      }

      const liveUser = verdict.user || sessionUser;
      socket.userId = liveUser.id || liveUser.uid || liveUser.registration_number || decoded.uid;
      socket.userRole = liveUser.role;
      socket.userName = liveUser.name || 'User';
      socket.userDepartment = liveUser.department || null;
      socket.userYear = liveUser.year ?? null;
      socket.userSection = liveUser.section || null;
      return next();
    } catch (error) {
      return next(new Error('Invalid token'));
    }
  });

  io.on('connection', (socket) => {
    console.log(`User connected: ${socket.userId}`);

    // Join user-specific room (use consistent naming)
    socket.join(`user:${socket.userId}`);

    // Join role-based room. userRole comes from the session-guard verdict's
    // live record (or, fail-open, the verified token claim / demo record),
    // never from anything the client sends after connecting.
    socket.join(`role:${socket.userRole}`);

    // Packet guard (size cap + per-event rate limits) for this socket's
    // events, including the chat events registered below.
    const clearPacketGuardState = installPacketGuard(socket);

    // Join department/class rooms (if data provided)
    socket.on('join:department', (data) => {
      if (!data || typeof data !== 'object') {
        return;
      }
      const requested = data.department;
      if (!isValidDepartmentName(requested)) {
        return;
      }

      // Validate the requested department against the authenticated user's own
      // department; admins may join any department room. A user with no known
      // department may not join any (previously the check was skipped for them,
      // letting them subscribe to every department's events).
      if (socket.userRole !== 'admin' && requested !== socket.userDepartment) {
        return;
      }

      socket.join(`dept:${requested}`);

      const year = normalizeYear(data.year);
      const section = normalizeSection(data.section);
      if (!year || !section) {
        return;
      }

      // Class rooms carry per-student attendance events. Staff may join any
      // class in their department; students (and any other role — previously
      // every non-student was treated as staff) may only join their own
      // year/section, under the authenticated record's canonical values rather
      // than client-supplied renderings (type/case tricks included).
      if (STAFF_ROLES.has(socket.userRole)) {
        socket.join(`class:${requested}-${year}${section}`);
        return;
      }
      if (socket.userYear === null || socket.userYear === undefined || !socket.userSection) {
        return;
      }
      if (year !== String(socket.userYear)) {
        return;
      }
      if (section.toLowerCase() !== String(socket.userSection).toLowerCase()) {
        return;
      }
      socket.join(`class:${requested}-${socket.userYear}${socket.userSection}`);
    });

    // Initialize chat service events
    if (chatService) {
      chatService.initializeChatSockets(socket);
    }

    // Handle disconnection (Socket.IO also auto-leaves all rooms, and the
    // chat service unregisters its active/typing state in its own handler).
    socket.on('disconnect', () => {
      clearPacketGuardState();
      console.log(`User disconnected: ${socket.userId}`);
    });

    // Heartbeat
    socket.on('ping', () => {
      socket.emit('pong');
    });
  });

  console.log('✓ Socket.IO initialized');
};

/**
 * Get Socket.IO instance
 */
const getChatService = () => chatService;

const getIO = () => {
  if (!io) {
    throw new Error('Socket.IO not initialized');
  }
  return io;
};

/**
 * Emit to specific user
 */
const emitToUser = (userId, event, data) => {
  if (io) {
    io.to(`user:${userId}`).emit(event, data);
  }
};

/**
 * Emit to role (all students, all teachers, etc.)
 */
const emitToRole = (role, event, data) => {
  if (io) {
    io.to(`role:${role}`).emit(event, data);
  }
};

/**
 * Emit to department
 */
const emitToDepartment = (department, event, data) => {
  if (io) {
    io.to(`dept:${department}`).emit(event, data);
  }
};

/**
 * Emit to class (department + year + section)
 */
const emitToClass = (department, year, section, event, data) => {
  if (io) {
    io.to(`class:${department}-${year}${section}`).emit(event, data);
  }
};

/**
 * Broadcast to all connected users
 */
const broadcast = (event, data) => {
  if (io) {
    io.emit(event, data);
  }
};

module.exports = {
  initializeSocket,
  getChatService,
  getIO,
  emitToUser,
  emitToRole,
  emitToDepartment,
  emitToClass,
  broadcast
};
