// Main JavaScript File

// Stylesheets gate script-driven widgets (chatbot panel) on <html class="js">.
// Only index.html sets it inline, so every other page must set it once scripts run.
document.documentElement.classList.add('js');

const SPLIT_DEV_PORTS = new Set(['3000', '4173', '5173', '5500', '8080']);
const API_URL = (window.location.hostname === 'localhost' && SPLIT_DEV_PORTS.has(window.location.port))
    ? 'http://localhost:5000/api'
    : '/api';

// Check if localStorage is available
let storageAvailable = false;
let sessionStorageAvailable = false;

try {
    const test = '__storage_test__';
    localStorage.setItem(test, test);
    localStorage.removeItem(test);
    storageAvailable = true;
} catch (e) {
    console.warn('localStorage is not available. Trying sessionStorage...');
}

// Try sessionStorage as fallback
if (!storageAvailable) {
    try {
        const test = '__storage_test__';
        sessionStorage.setItem(test, test);
        sessionStorage.removeItem(test);
        sessionStorageAvailable = true;
        console.log('Using sessionStorage as fallback');
    } catch (e) {
        console.warn('sessionStorage also not available. Using in-memory storage (will not persist across page reloads).');
    }
}

// In-memory storage fallback (won't persist across pages)
const memoryStorage = {};
const SESSION_TIMEOUT_MS = 20 * 60 * 1000;
const POST_LOGOUT_REDIRECT_KEY = 'postLogoutRedirectTarget';
const POST_LOGOUT_REDIRECT_AT_KEY = 'postLogoutRedirectTimestamp';
const POST_LOGOUT_REDIRECT_REASON_KEY = 'postLogoutRedirectReason';
const PUBLIC_HOME_PATHS = new Set(['/', '/index.html']);
const PUBLIC_AUTH_PATHS = new Set(['/login', '/login.html', '/register', '/register.html']);
const SESSION_INVALID_LOGOUT_REASON = 'session_invalid';
let authExpiryHandled = false;
const AUTH_STORAGE_KEYS = [
    'accessToken',
    'refreshToken',
    'user',
    'token',
    'prototypeMode',
    'demoRole',
    'rememberedUser',
    'lastActivityTimestamp',
    'sessionId',
    'sessionStartTimestamp',
    'pageAccessToken',
    'pageAccessTokenTimestamp',
    'pageAccessTokenPath',
    'loginRedirect',
    'loginMessage',
    // Per-user data that must not survive into the next person's session.
    'firebaseIdToken',
    'profilePicture',
    'recentDownloads'
];

function getRawStorageItem(storageObject, key) {
    if (!storageObject) return null;
    try {
        return storageObject.getItem(key);
    } catch (error) {
        return null;
    }
}

function removeRawStorageItem(storageObject, key) {
    if (!storageObject) return;
    try {
        storageObject.removeItem(key);
    } catch (error) {
        // Ignore storage errors
    }
}

function clearMatchingStorageKeys(storageObject, predicate, preserveKeys = new Set()) {
    if (!storageObject) return;

    try {
        Object.keys(storageObject).forEach((key) => {
            if (!preserveKeys.has(key) && predicate(key)) {
                storageObject.removeItem(key);
            }
        });
    } catch (error) {
        // Ignore storage errors
    }
}

function clearMemoryStorage() {
    Object.keys(memoryStorage).forEach((key) => delete memoryStorage[key]);
}

function setPostLogoutRedirect(target = '/index.html', reason = 'session_timeout') {
    try {
        localStorage.setItem(POST_LOGOUT_REDIRECT_KEY, target);
        localStorage.setItem(POST_LOGOUT_REDIRECT_AT_KEY, Date.now().toString());
        localStorage.setItem(POST_LOGOUT_REDIRECT_REASON_KEY, reason);
    } catch (error) {
        // Ignore storage errors
    }
}

function clearPostLogoutRedirect() {
    removeRawStorageItem(localStorage, POST_LOGOUT_REDIRECT_KEY);
    removeRawStorageItem(localStorage, POST_LOGOUT_REDIRECT_AT_KEY);
    removeRawStorageItem(localStorage, POST_LOGOUT_REDIRECT_REASON_KEY);
}

function resolveNavigationPath(href) {
    if (!href || typeof href !== 'string') return null;

    if (href.startsWith('#')) {
        return decodeVisiblePathname(window.location.pathname);
    }

    try {
        const pathname = new URL(href, window.location.origin).pathname;
        return decodeVisiblePathname(pathname);
    } catch (error) {
        return null;
    }
}

function decodeVisiblePathname(pathname = window.location.pathname) {
    if (!pathname || typeof pathname !== 'string' || !pathname.startsWith('/r/')) {
        return pathname;
    }

    try {
        const encoded = pathname.slice(3);
        let b64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
        while (b64.length % 4) b64 += '=';
        const decoded = atob(b64);
        const queryIndex = decoded.indexOf('?');
        const hashIndex = decoded.indexOf('#');
        let cutIndex = decoded.length;

        if (queryIndex !== -1) cutIndex = Math.min(cutIndex, queryIndex);
        if (hashIndex !== -1) cutIndex = Math.min(cutIndex, hashIndex);

        return decoded.slice(0, cutIndex) || pathname;
    } catch (error) {
        return pathname;
    }
}

function shouldClearPostLogoutRedirectForLink(href) {
    const pathname = resolveNavigationPath(href);
    return pathname ? PUBLIC_AUTH_PATHS.has(pathname) : false;
}

function initPublicAuthLinkGuard() {
    document.addEventListener('click', (event) => {
        const link = event.target.closest('a[href]');
        if (!link) return;

        const href = link.getAttribute('href');
        if (!shouldClearPostLogoutRedirectForLink(href)) {
            return;
        }

        clearPostLogoutRedirect();
    }, true);
}

function getLastActivityTimestamp() {
    const sessionActivity = parseInt(getRawStorageItem(sessionStorage, 'lastActivityTimestamp') || '0', 10);
    const localActivity = parseInt(getRawStorageItem(localStorage, 'lastActivityTimestamp') || '0', 10);
    return Math.max(sessionActivity, localActivity, 0);
}

function hasStoredAuthState() {
    return Boolean(
        getRawStorageItem(localStorage, 'accessToken') ||
        getRawStorageItem(localStorage, 'user') ||
        getRawStorageItem(sessionStorage, 'accessToken') ||
        getRawStorageItem(sessionStorage, 'user')
    );
}

function hasExpiredSessionByInactivity() {
    const lastActivity = getLastActivityTimestamp();
    if (!lastActivity) return false;
    return Date.now() - lastActivity >= SESSION_TIMEOUT_MS;
}

function clearAppCaches() {
    const cacheTasks = [];

    if ('serviceWorker' in navigator) {
        const notifyServiceWorker = (registration) => {
            try {
                registration?.active?.postMessage({ type: 'CLEAR_APP_CACHE' });
            } catch (error) {
                // Ignore messaging errors
            }
        };

        if (navigator.serviceWorker.controller) {
            try {
                navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_APP_CACHE' });
            } catch (error) {
                // Ignore messaging errors
            }
        }

        cacheTasks.push(
            navigator.serviceWorker.ready
                .then(notifyServiceWorker)
                .catch(() => {})
        );
    }

    if ('caches' in window) {
        cacheTasks.push(
            caches.keys()
                .then((cacheNames) => Promise.all(
                    cacheNames
                        .filter((cacheName) => cacheName.startsWith('iter-'))
                        .map((cacheName) => caches.delete(cacheName))
                ))
                .catch(() => {})
        );
    }

    return Promise.allSettled(cacheTasks);
}

/**
 * IndexedDB holds the offline data cache and the persisted Firebase Auth user.
 * Both belong to whoever just signed out, so drop them with the session.
 */
function clearUserScopedBrowserData() {
    try {
        // offline-cache.js publishes itself as APP.OfflineCache; the old lookup on
        // window.OfflineCache never found it, so the previous user's offline
        // attendance / marks / timetable snapshots survived sign-out.
        const offlineCache = (window.APP && window.APP.OfflineCache) || window.OfflineCache;
        if (offlineCache && typeof offlineCache.clearAll === 'function') {
            Promise.resolve(offlineCache.clearAll()).catch(() => {});
        }
    } catch (e) {
        // Ignore: offline cache is optional.
    }

    try {
        if (window.indexedDB && typeof window.indexedDB.deleteDatabase === 'function') {
            // Firebase Auth's persisted sign-in; equivalent to signOut() for later page loads.
            window.indexedDB.deleteDatabase('firebaseLocalStorageDb');
        }
    } catch (e) {
        // Ignore: nothing to clear or storage blocked.
    }
}

function clearClientState(options = {}) {
    authExpiryHandled = false;

    const preserveTheme = options.preserveTheme !== false;
    const preserveLogoutReason = options.preserveLogoutReason === true;
    const preservePostLogoutRedirect = options.preservePostLogoutRedirect === true;
    const clearCaches = options.clearCaches !== false;

    clearMemoryStorage();
    Socket.disconnect();

    const localPreserveKeys = new Set();
    const sessionPreserveKeys = new Set();

    if (preserveTheme) {
        localPreserveKeys.add('theme');
        sessionPreserveKeys.add('theme');
    }

    if (preserveLogoutReason) {
        sessionPreserveKeys.add('logoutReason');
    }

    if (preservePostLogoutRedirect) {
        localPreserveKeys.add(POST_LOGOUT_REDIRECT_KEY);
        localPreserveKeys.add(POST_LOGOUT_REDIRECT_AT_KEY);
        localPreserveKeys.add(POST_LOGOUT_REDIRECT_REASON_KEY);
    }

    AUTH_STORAGE_KEYS.forEach((key) => {
        if (!localPreserveKeys.has(key)) removeRawStorageItem(localStorage, key);
        if (!sessionPreserveKeys.has(key)) removeRawStorageItem(sessionStorage, key);
    });

    clearMatchingStorageKeys(
        localStorage,
        (key) => key.startsWith('portal') || key.startsWith('soa') || key.includes('retry'),
        localPreserveKeys
    );
    clearMatchingStorageKeys(
        sessionStorage,
        (key) => key.startsWith('portal') || key.startsWith('soa') || key.includes('retry'),
        sessionPreserveKeys
    );

    // Dashboard caches (attendance, marks, assignments ...) are not user-scoped,
    // so a shared browser would show the previous user's data after sign-in.
    // The teacher and admin dashboards cache their stats under their own prefixes.
    const isUserDataKey = (key) => key.startsWith('dashboard_') || key.startsWith('teacher_') || key.startsWith('admin_');
    clearMatchingStorageKeys(localStorage, isUserDataKey, localPreserveKeys);
    clearMatchingStorageKeys(sessionStorage, isUserDataKey, sessionPreserveKeys);
    clearUserScopedBrowserData();

    if (!preservePostLogoutRedirect) {
        clearPostLogoutRedirect();
    }

    if (clearCaches) {
        clearAppCaches().catch(() => {});
    }
}

function sanitizeExpiredPublicSession() {
    if (decodeVisiblePathname(window.location.pathname).startsWith('/dashboard/')) {
        return false;
    }

    const accessToken = getRawStorageItem(localStorage, 'accessToken') || getRawStorageItem(sessionStorage, 'accessToken');
    const user = getRawStorageItem(localStorage, 'user') || getRawStorageItem(sessionStorage, 'user');
    const hasMismatchedAuthState = Boolean(accessToken) !== Boolean(user);
    const hasExpiredAuthState = hasStoredAuthState() && hasExpiredSessionByInactivity();

    if (!hasMismatchedAuthState && !hasExpiredAuthState) {
        return false;
    }

    clearClientState({
        preserveTheme: true,
        preserveLogoutReason: true,
        preservePostLogoutRedirect: true
    });
    return true;
}

function isSameOriginReferrer() {
    if (!document.referrer) return false;
    try {
        return new URL(document.referrer, window.location.origin).origin === window.location.origin;
    } catch (error) {
        return false;
    }
}

// Navigation targets reach here from localStorage (post-logout redirect)
// and from server-supplied fields via APP.navigateToDashboard (e.g. the
// connect-portal redirectTo). Only same-origin targets may navigate:
// new URL() parsing rejects javascript:/data: schemes (origin 'null'),
// protocol-relative and backslash-relative off-origin URLs alike.
function isSafeSameOriginNavigation(target) {
    if (typeof target !== 'string' || !target) return false;
    try {
        return new URL(target, window.location.origin).origin === window.location.origin;
    } catch (error) {
        return false;
    }
}

function consumePostLogoutRedirect(currentPath = decodeVisiblePathname(window.location.pathname)) {
    const target = getRawStorageItem(localStorage, POST_LOGOUT_REDIRECT_KEY);
    const timestamp = parseInt(getRawStorageItem(localStorage, POST_LOGOUT_REDIRECT_AT_KEY) || '0', 10);

    if (!target) return false;

    if (!timestamp || Date.now() - timestamp > SESSION_TIMEOUT_MS) {
        clearPostLogoutRedirect();
        return false;
    }

    if (!PUBLIC_AUTH_PATHS.has(currentPath)) {
        return false;
    }

    // Only honor the redirect target when the navigation is internal
    // (same-origin referrer, e.g. an in-app link click or back/forward).
    // A direct external entry to /login must not bounce the user away.
    if (!isSameOriginReferrer()) {
        clearPostLogoutRedirect();
        return false;
    }

    if (!isSafeSameOriginNavigation(target)) {
        clearPostLogoutRedirect();
        return false;
    }

    clearPostLogoutRedirect();
    window.location.replace(target);
    return true;
}

function handleAuthExpiry() {
    authExpiryHandled = true;

    if (window.SessionTimeout && typeof window.SessionTimeout.logout === 'function') {
        window.SessionTimeout.logout(SESSION_INVALID_LOGOUT_REASON);
    } else {
        setPostLogoutRedirect('/index.html', SESSION_INVALID_LOGOUT_REASON);
        clearClientState({
            preserveTheme: true,
            preserveLogoutReason: true,
            preservePostLogoutRedirect: true
        });
        window.location.replace('/index.html');
    }
}

function resetAuthExpiryHandled() {
    authExpiryHandled = false;
}

// Local Storage Helper with multiple fallbacks
// Auth tokens are persisted to localStorage only (shared across tabs is intended);
// non-sensitive UI state goes to sessionStorage only. Reads check both stores
// during the transition so pre-existing entries keep working.
const AUTH_LOCAL_ONLY_KEYS = new Set(['accessToken', 'refreshToken', 'user', 'token', 'firebaseIdToken']);
// Theme is a durable preference, not a session value: it must survive new
// tabs and browser restarts exactly like the user chose it.
const UI_SESSION_ONLY_KEYS = new Set(['prototypeMode', 'demoRole', 'rememberedUser']);
const Storage = {
    get(key) {
        // Try localStorage first
        if (storageAvailable) {
            try {
                const item = localStorage.getItem(key);
                return item ? JSON.parse(item) : null;
            } catch (error) {
                // Fall through to next option
            }
        }

        // Try sessionStorage second
        if (sessionStorageAvailable) {
            try {
                const item = sessionStorage.getItem(key);
                return item ? JSON.parse(item) : null;
            } catch (error) {
                // Fall through to next option
            }
        }

        // Use memory storage last
        return memoryStorage[key] !== undefined ? memoryStorage[key] : null;
    },

    set(key, value) {
        // Scope the write to the appropriate store(s)
        const localOnly = AUTH_LOCAL_ONLY_KEYS.has(key);
        const sessionOnly = UI_SESSION_ONLY_KEYS.has(key);
        let saved = false;

        // Try localStorage (skipped for sessionStorage-scoped UI state)
        if (storageAvailable && !sessionOnly) {
            try {
                localStorage.setItem(key, JSON.stringify(value));
                saved = true;
            } catch (error) {
                // Continue to try other methods
            }
        }

        // Try sessionStorage (skipped for auth tokens)
        if (sessionStorageAvailable && !localOnly) {
            try {
                sessionStorage.setItem(key, JSON.stringify(value));
                saved = true;
            } catch (error) {
                // Continue to try other methods
            }
        }

        // Always keep in memory as last resort
        memoryStorage[key] = value;

        if (!saved && !sessionStorageAvailable) {
            console.warn(`Storage unavailable: ${key} will not persist across page reloads`);
        }
    },

    remove(key) {
        delete memoryStorage[key];

        if (storageAvailable) {
            try {
                localStorage.removeItem(key);
            } catch (error) {
                // Silent fail
            }
        }

        if (sessionStorageAvailable) {
            try {
                sessionStorage.removeItem(key);
            } catch (error) {
                // Silent fail
            }
        }
    },

    clear() {
        Object.keys(memoryStorage).forEach(key => delete memoryStorage[key]);

        if (storageAvailable) {
            try {
                localStorage.clear();
            } catch (error) {
                // Silent fail
            }
        }

        if (sessionStorageAvailable) {
            try {
                sessionStorage.clear();
            } catch (error) {
                // Silent fail
            }
        }
    }
};

// API Helper
const API = {
    async request(endpoint, options = {}) {
        const token = Storage.get('accessToken');

        // Auth endpoints must surface their own 401s to the page-level error
        // handler (e.g. a failed login shows its message on login.html) instead
        // of triggering the global session-expiry redirect.
        const isAuthEndpoint = endpoint.startsWith('/auth/login')
            || endpoint.startsWith('/auth/register')
            || endpoint.startsWith('/auth/google-login')
            // A wrong current password is a user error, not an expired session.
            || endpoint.startsWith('/users/password');

        const config = {
            ...options,
            headers: {
                'Content-Type': 'application/json',
                ...options.headers,
            }
        };

        if (token && !config.headers.Authorization) {
            config.headers.Authorization = `Bearer ${token}`;
        }

        try {
            const response = await fetch(`${API_URL}${endpoint}`, config);

            const contentType = response.headers ? (response.headers.get('content-type') || '') : '';
            let data = null;
            if (contentType.includes('application/json')) {
                try {
                    data = await response.json();
                } catch (parseError) {
                    data = null;
                }
            }

            if (!data) {
                const error = new Error(`Server error (HTTP ${response.status})`);
                error.status = response.status;
                error.data = null;

                if (response.status === 401 && !authExpiryHandled && !isAuthEndpoint) {
                    handleAuthExpiry();
                }

                throw error;
            }

            if (!response.ok) {
                // express-validator 400s carry only errors[] ({msg,path}) with
                // no message/error field; surface those messages instead of
                // flattening to 'Request failed', and keep the raw list plus a
                // first-wins per-field map for pages that render field errors.
                const validationErrors = Array.isArray(data.errors) ? data.errors : null;
                const uniqueMessages = validationErrors
                    ? [...new Set(validationErrors.map((item) => String(item?.msg ?? '')).filter(Boolean))]
                    : [];
                const message = data.message || data.error || (uniqueMessages.length ? uniqueMessages.join('; ') : 'Request failed');
                const error = new Error(message);
                error.status = response.status;
                error.data = data;

                if (validationErrors) {
                    error.errors = validationErrors;
                    const fieldErrors = {};
                    validationErrors.forEach((item) => {
                        const field = item?.path || item?.param;
                        const msg = String(item?.msg ?? '');
                        if (field && msg && !Object.prototype.hasOwnProperty.call(fieldErrors, field)) {
                            fieldErrors[field] = msg;
                        }
                    });
                    error.fieldErrors = fieldErrors;
                }

                if (response.status === 401 && !authExpiryHandled && !isAuthEndpoint) {
                    handleAuthExpiry();
                }

                throw error;
            }

            return data;
        } catch (error) {
            console.error('API request error:', error);
            throw error;
        }
    },

    get(endpoint) {
        return this.request(endpoint);
    },

    post(endpoint, body) {
        return this.request(endpoint, {
            method: 'POST',
            body: JSON.stringify(body)
        });
    },

    put(endpoint, body) {
        return this.request(endpoint, {
            method: 'PUT',
            body: JSON.stringify(body)
        });
    },

    delete(endpoint) {
        return this.request(endpoint, {
            method: 'DELETE'
        });
    }
};

// Authenticated file downloads.
// A plain <a href="/api/files/download/ID"> navigation cannot carry the Bearer
// token, so the server answers 401 and the user gets a JSON error page instead
// of the file. These links are intercepted and fetched with the token instead.
const AUTH_DOWNLOAD_PATTERN = /^\/api\/(files\/download\/[^/]+|notes\/[^/]+\/(download|view))$/;

function filenameFromDisposition(header, fallback) {
    if (!header) return fallback;
    const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header);
    if (utf8) {
        try { return decodeURIComponent(utf8[1]); } catch (_) { /* fall through */ }
    }
    const plain = /filename="?([^";]+)"?/i.exec(header);
    return plain ? plain[1] : fallback;
}

async function downloadWithAuth(url, fallbackName = 'download') {
    const token = Storage.get('accessToken');
    const response = await fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
    });

    if (!response.ok) {
        let message = `Download failed (HTTP ${response.status})`;
        try {
            const data = await response.json();
            message = data.message || message;
        } catch (_) { /* body was not JSON */ }
        if (response.status === 401 && !authExpiryHandled) {
            handleAuthExpiry();
        }
        throw new Error(message);
    }

    const blob = await response.blob();
    const name = filenameFromDisposition(response.headers.get('content-disposition'), fallbackName);
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

if (typeof document !== 'undefined') {
    document.addEventListener('click', (event) => {
        const anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
        if (!anchor) return;

        let path;
        try {
            path = new URL(anchor.getAttribute('href'), window.location.origin).pathname;
        } catch (_) {
            return;
        }
        if (!AUTH_DOWNLOAD_PATTERN.test(path)) return;

        event.preventDefault();
        downloadWithAuth(path, anchor.textContent.trim() || 'download').catch((error) => {
            console.error('Download failed:', error);
            if (typeof showToast === 'function') showToast(error.message || 'Download failed', 'error');
        });
    });
}

// Socket.IO Helper
let socket = null;
let socketClientLoadingPromise = null;
const pendingSocketListeners = [];

function flushPendingSocketListeners(activeSocket) {
    if (!activeSocket) return;

    while (pendingSocketListeners.length > 0) {
        const { event, callback } = pendingSocketListeners.shift();
        activeSocket.on(event, callback);
    }
}

function loadSocketClient() {
    if (typeof io !== 'undefined') {
        return Promise.resolve();
    }

    if (socketClientLoadingPromise) {
        return socketClientLoadingPromise;
    }

    socketClientLoadingPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = '/socket.io/socket.io.js';
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error('Failed to load Socket.IO client'));
        document.head.appendChild(script);
    }).catch((error) => {
        console.error('Socket client load error:', error);
        return null;
    }).finally(() => {
        if (typeof io === 'undefined') {
            socketClientLoadingPromise = null;
        }
    });

    return socketClientLoadingPromise;
}

const Socket = {
    connect() {
        const token = Storage.get('accessToken');
        if (!token) return;
        // Reuse any live-or-connecting socket. Checking only `connected` let two
        // callers racing the socket.io script load each create a connection, and the
        // orphaned one survived logout holding the old token.
        if (socket) return socket;

        if (typeof io === 'undefined') {
            loadSocketClient().then(() => {
                if (typeof io !== 'undefined') {
                    this.connect();
                }
            });
            return null;
        }

        // Same server as the API: the page's own origin, or port 5000 in split dev
        const socketUrl = API_URL.startsWith('http')
            ? API_URL.replace(/\/api$/, '')
            : window.location.origin;

        socket = io(socketUrl, {
            auth: { token }
        });

        // Expose the live socket for session-timeout / other consumers
        (window.APP = window.APP || {}).socket = socket;

        socket.on('connect', () => {
            console.log('Socket connected');
            const user = Storage.get('user');
            if (user) {
                socket.emit('join:department', {
                    department: user.department,
                    year: user.year,
                    section: user.section
                });
            }
            flushPendingSocketListeners(socket);
        });

        socket.on('disconnect', (reason) => {
            console.log('Socket disconnected:', reason);
            // Refresh the auth payload so an automatic reconnect uses the
            // current token instead of the stale one captured at connect time.
            if (socket && reason !== 'io client disconnect') {
                const currentToken = Storage.get('accessToken');
                if (currentToken) {
                    socket.auth = { token: currentToken };
                }
            }
        });

        return socket;
    },

    disconnect() {
        if (socket) {
            socket.disconnect();
            socket = null;
        }
    },

    on(event, callback) {
        const activeSocket = socket || this.connect();
        if (activeSocket) {
            activeSocket.on(event, callback);
            return;
        }

        pendingSocketListeners.push({ event, callback });
    },

    emit(event, data) {
        if (socket) {
            socket.emit(event, data);
        }
    }
};

// Socket.on has no dedup/off, so re-evaluating this script (or re-calling
// registerSocketHandlers) would stack a duplicate announcement:new listener
// and double every toast (mirrors live-updates.js register()). Set the flag
// only after Socket.on succeeds; clear it on throw so a failed registration
// can be retried. The window mirror survives re-evaluation, which gets a
// fresh module-level binding.
let socketHandlersRegistered = Boolean(window.__mainSocketHandlersRegistered);

function registerSocketHandlers() {
    if (socketHandlersRegistered) return;

    try {
        Socket.on('announcement:new', (payload) => {
            try {
                const data = payload || {};
                if (window.Toast && typeof window.Toast.show === 'function') {
                    window.Toast.show({
                        type: 'info',
                        title: 'NEW ANNOUNCEMENT',
                        message: data.message || data.title || ''
                    });
                }

                const notificationCenter = window.notificationCenter;
                if (notificationCenter && typeof notificationCenter.loadNotifications === 'function') {
                    notificationCenter.loadNotifications();
                } else {
                    window.dispatchEvent(new CustomEvent('notifications:refresh'));
                }
            } catch (error) {
                console.warn('Failed to handle announcement:', error);
            }
        });
        socketHandlersRegistered = true;
        window.__mainSocketHandlersRegistered = true;
    } catch (error) {
        socketHandlersRegistered = false;
        window.__mainSocketHandlersRegistered = false;
        throw error;
    }
}

registerSocketHandlers();

// Theme Toggle
function ensureThemeToggle() {
    if (!document.body || document.getElementById('themeToggle')) return;

    const themeToggle = document.createElement('button');
    themeToggle.type = 'button';
    themeToggle.id = 'themeToggle';
    themeToggle.className = 'theme-toggle';
    themeToggle.title = 'Toggle theme';
    themeToggle.setAttribute('aria-label', 'Toggle dark and light theme');
    themeToggle.innerHTML = '<span class="theme-icon" aria-hidden="true"></span>';

    document.body.appendChild(themeToggle);
}

function applyThemeToggleFallback(themeToggle) {
    if (!themeToggle) return;

    const computed = window.getComputedStyle(themeToggle);
    if (computed.position !== 'static') {
        themeToggle.dataset.fallbackStyled = 'false';
        return;
    }

    themeToggle.style.position = 'fixed';
    themeToggle.style.right = '20px';
    themeToggle.style.bottom = '20px';
    themeToggle.style.width = '54px';
    themeToggle.style.height = '54px';
    themeToggle.style.display = 'inline-flex';
    themeToggle.style.alignItems = 'center';
    themeToggle.style.justifyContent = 'center';
    themeToggle.style.border = '1px solid rgba(255, 255, 255, 0.2)';
    themeToggle.style.borderRadius = '999px';
    themeToggle.style.background = 'rgba(15, 15, 18, 0.92)';
    themeToggle.style.boxShadow = '0 16px 40px rgba(0, 0, 0, 0.28)';
    themeToggle.style.color = '#f6f3ee';
    themeToggle.style.backdropFilter = 'blur(18px)';
    themeToggle.style.webkitBackdropFilter = 'blur(18px)';
    themeToggle.style.cursor = 'pointer';
    themeToggle.style.zIndex = '1000';
    themeToggle.style.fontSize = '1.15rem';
    themeToggle.dataset.fallbackStyled = 'true';
}

function resolveInitialTheme() {
    let storedTheme = Storage.get('theme');
    if (storedTheme !== 'light' && storedTheme !== 'dark') {
        try {
            const raw = localStorage.getItem('theme') ?? sessionStorage.getItem('theme');
            if (raw === 'light' || raw === 'dark') storedTheme = raw;
        } catch (_) {}
    }
    if (storedTheme === 'light' || storedTheme === 'dark') return storedTheme;
    return 'light';
}

function initThemeToggle() {
    ensureThemeToggle();

    const themeToggle = document.getElementById('themeToggle');
    if (!themeToggle) return;

    applyThemeToggleFallback(themeToggle);

    if (themeToggle.dataset.bound === 'true') {
        const currentTheme = resolveInitialTheme();
        document.body.classList.toggle('light-theme', currentTheme === 'light');
        updateThemeIcon(currentTheme);
        updateThemeColor(currentTheme);
        return;
    }

    const currentTheme = resolveInitialTheme();
    document.body.classList.toggle('light-theme', currentTheme === 'light');
    document.documentElement.style.colorScheme = currentTheme;
    updateThemeIcon(currentTheme);
    updateThemeColor(currentTheme);

    themeToggle.addEventListener('click', () => {
        const isDark = !document.body.classList.contains('light-theme');
        const newTheme = isDark ? 'light' : 'dark';

        document.documentElement.classList.add('theme-transitioning');
        document.body.classList.toggle('light-theme');
        document.documentElement.style.colorScheme = newTheme;
        Storage.set('theme', newTheme);
        updateThemeIcon(newTheme);
        updateThemeColor(newTheme);
        window.dispatchEvent(new CustomEvent('app:themechange', { detail: { lightTheme: document.body.classList.contains('light-theme') } }));
        window.setTimeout(() => document.documentElement.classList.remove('theme-transitioning'), 260);
    });

    // A choice made in one tab is the choice everywhere; keep other tabs in sync.
    window.addEventListener('storage', (event) => {
        if (event.key !== 'theme' || event.newValue === null) return;
        let nextTheme = event.newValue;
        try {
            nextTheme = JSON.parse(event.newValue);
        } catch (error) {
            nextTheme = event.newValue.replace(/"/g, '');
        }
        if (nextTheme !== 'light' && nextTheme !== 'dark') return;
        document.body.classList.toggle('light-theme', nextTheme === 'light');
        updateThemeIcon(nextTheme);
        updateThemeColor(nextTheme);
        window.dispatchEvent(new CustomEvent('app:themechange', { detail: { lightTheme: document.body.classList.contains('light-theme') } }));
    });

    themeToggle.dataset.bound = 'true';
}

function updateThemeColor(theme) {
    // Native controls and scrollbars follow color-scheme; the page bootstrap sets it
    // once at load, so it has to be kept in step whenever the theme is toggled.
    try {
        document.documentElement.style.colorScheme = theme === 'light' ? 'light' : 'dark';
    } catch (e) {
        // Ignore: purely cosmetic.
    }

    const meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) return;
    meta.setAttribute('content', theme === 'light' ? '#f2f4ee' : '#0b1411');
}

function updateThemeIcon(theme) {
    const themeToggle = document.getElementById('themeToggle');
    const themeIcon = document.querySelector('.theme-icon');
    // The icon is drawn by CSS from the body theme (.theme-icon); no text is written.

    if (themeToggle?.dataset.fallbackStyled === 'true') {
        const isLight = theme === 'light';
        themeToggle.style.background = isLight ? 'rgba(248, 242, 236, 0.96)' : 'rgba(15, 15, 18, 0.92)';
        themeToggle.style.borderColor = isLight ? 'rgba(29, 29, 32, 0.12)' : 'rgba(255, 255, 255, 0.2)';
        themeToggle.style.color = isLight ? '#19191b' : '#f6f3ee';
        themeToggle.style.boxShadow = isLight
            ? '0 16px 40px rgba(116, 86, 74, 0.18)'
            : '0 16px 40px rgba(0, 0, 0, 0.28)';
    }
}

// Copy to Clipboard
window.copyToClipboard = function (text) {
    navigator.clipboard.writeText(text).then(() => {
        showToast('Copied to clipboard!', 'success');
    }).catch(err => {
        console.error('Failed to copy:', err);
        showToast('Failed to copy', 'error');
    });
};

// Toast Notification
function showToast(message, type = 'info') {
    if (typeof window !== 'undefined' && window.Toast && typeof window.Toast.show === 'function') {
        window.Toast.show({ type: type, message: message });
        return;
    }

    const toast = document.createElement('div');
    toast.className = `toast toast-${type} toast-enter`;
    // Fallback toasts (Toast widget not loaded) still need a live region.
    toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
    toast.setAttribute('aria-live', type === 'error' ? 'assertive' : 'polite');
    toast.textContent = message;

    toast.style.cssText = `
        position: fixed;
        top: 20px;
        right: 20px;
        padding: 0.85rem 1.15rem;
        background: var(--color-paper-2, #111111);
        backdrop-filter: blur(10px);
        border: 1px solid var(--color-rule, rgba(255,255,255,0.08));
        border-left: 3px solid var(--primary, #d71921);
        border-radius: 10px;
        color: var(--color-ink, var(--text-primary, #f6f3ee));
        font-family: 'Spline Sans Mono', ui-monospace, monospace;
        font-size: 0.8rem;
        z-index: 10000;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.4);
    `;

    document.body.appendChild(toast);

    setTimeout(() => {
        toast.classList.remove('toast-enter');
        toast.classList.add('toast-exit');
        setTimeout(() => toast.remove(), 300);
    }, 3000);
}

// Form Validation
function validateForm(form) {
    const inputs = form.querySelectorAll('input[required], select[required], textarea[required]');
    let isValid = true;

    inputs.forEach(input => {
        if (!input.value.trim()) {
            isValid = false;
            input.classList.add('error');
        } else {
            input.classList.remove('error');
        }
    });

    return isValid;
}

// Loading Spinner
function showLoading(element) {
    element.innerHTML = '<div class="spinner"></div>';
    element.disabled = true;
}

function hideLoading(element, originalContent) {
    element.innerHTML = originalContent;
    element.disabled = false;
}

// Format Date
function formatDate(dateString) {
    const date = new Date(dateString);
    return date.toLocaleDateString('en-IN', {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
    });
}

// Format Time
function formatTime(timeString) {
    const [hours, minutes] = timeString.split(':');
    const hour = parseInt(hours);
    const ampm = hour >= 12 ? 'PM' : 'AM';
    const formattedHour = hour % 12 || 12;
    return `${formattedHour}:${minutes} ${ampm}`;
}

// Debounce Function
function debounce(func, wait) {
    let timeout;
    return function executedFunction(...args) {
        const later = () => {
            clearTimeout(timeout);
            func(...args);
        };
        clearTimeout(timeout);
        timeout = setTimeout(later, wait);
    };
}

// Mobile Menu Toggle
function initMobileMenu() {
    const mobileMenuBtn = document.getElementById('mobileMenuBtn');
    const navLinks = document.querySelector('.nav-links');

    if (mobileMenuBtn && navLinks) {
        if (document.body.dataset.mobileMenuEnhanced === 'true' || mobileMenuBtn.dataset.menuEnhanced === 'true') {
            return;
        }

        mobileMenuBtn.addEventListener('click', () => {
            const isActive = mobileMenuBtn.classList.toggle('active');
            navLinks.classList.toggle('active', isActive);
            mobileMenuBtn.setAttribute('aria-expanded', String(isActive));
        });
    }
}

// Auth Check
function checkAuth() {
    const token = Storage.get('accessToken');
    const user = Storage.get('user');

    if (!token || !user) {
        return null;
    }

    return user;
}

// Logout
function logout(reason) {
    const logoutReason = typeof reason === 'string' && reason ? reason : 'user_initiated';
    const refreshToken = Storage.get('refreshToken');

    if (refreshToken) {
        API.post('/auth/logout', { refreshToken }).catch(() => { });
    }

    // Use SessionTimeout.logout if available (ensures proper cleanup)
    if (window.SessionTimeout && typeof window.SessionTimeout.logout === 'function') {
        window.SessionTimeout.logout(logoutReason);
    } else {
        // Fallback: manual cleanup and redirect
        try {
            sessionStorage.setItem('logoutReason', logoutReason);
        } catch (e) {
            // Ignore
        }

        setPostLogoutRedirect('/index.html', logoutReason);
        clearClientState({
            preserveTheme: true,
            preserveLogoutReason: true,
            preservePostLogoutRedirect: true
        });
        
        window.location.replace('/index.html');
    }
}

// Initialize
document.addEventListener('DOMContentLoaded', () => {
    const currentPage = decodeVisiblePathname(window.location.pathname);

    initPublicAuthLinkGuard();

    const clearedExpiredPublicSession = sanitizeExpiredPublicSession();
    if (clearedExpiredPublicSession && PUBLIC_AUTH_PATHS.has(currentPage)) {
        window.location.replace('/index.html');
        return;
    }

    if (consumePostLogoutRedirect(currentPage)) {
        return;
    }

    ensureThemeToggle();
    initThemeToggle();
    initMobileMenu();

    // Check if user is logged in and redirect if needed
    const user = checkAuth();

    if (user && !PUBLIC_AUTH_PATHS.has(currentPage) && !PUBLIC_HOME_PATHS.has(currentPage) && !hasExpiredSessionByInactivity()) {
        Socket.connect();
    }

    // Only redirect from landing page, allow access to login page
    if (user && PUBLIC_HOME_PATHS.has(currentPage) && !hasExpiredSessionByInactivity()) {
        // Redirect to dashboard based on role
        const dashboardUrls = {
            student: '/dashboard/student.html',
            teacher: '/dashboard/teacher.html',
            admin: '/dashboard/admin.html'
        };
        const redirectUrl = dashboardUrls[user.role] || '/dashboard/student.html';
        
        // Create page access token before redirecting
        if (window.PageAccessToken && typeof window.PageAccessToken.createPageAccessToken === 'function') {
            window.PageAccessToken.createPageAccessToken(redirectUrl);
        }
        
        // Use encoded URL for navigation
        if (window.LinkEncoding && typeof window.LinkEncoding.navigateTo === 'function') {
            window.LinkEncoding.navigateTo(redirectUrl);
        } else {
            window.location.href = redirectUrl;
        }

        return;
    }

    const swEligible = location.protocol === 'https:' || location.hostname === 'localhost';
    if (
        swEligible &&
        typeof navigator !== 'undefined' &&
        'serviceWorker' in navigator &&
        navigator.serviceWorker &&
        typeof navigator.serviceWorker.register === 'function'
    ) {
        navigator.serviceWorker.register('/service-worker.js').catch(() => { });
    }
});

window.ensureThemeToggle = ensureThemeToggle;

// Helper functions
function isAuthenticated() {
    return !!Storage.get('accessToken');
}

function getUserRole() {
    const user = Storage.get('user');
    return user ? user.role : null;
}

// Role guard for dashboard subpages.
// Returns true when the signed-in user's role matches requiredRole exactly
// (strict per-role, matching the dashboard shells' model). Otherwise shows a
// toast and redirects to the correct role dashboard (or login if signed out).
function requirePageRole(requiredRole) {
    const user = checkAuth();

    if (!user) {
        try { window.location.replace('/login.html'); } catch (_) { }
        return false;
    }

    const role = getUserRole();
    if (role !== requiredRole) {
        showToast('Access denied', 'error');
        const dashboards = {
            student: '/dashboard/student.html',
            teacher: '/dashboard/teacher.html',
            admin: '/dashboard/admin.html'
        };
        // Send the user to their OWN dashboard; the required role's page is the one they were denied.
        const target = dashboards[role] || '/index.html';
        setTimeout(() => {
            try {
                if (window.LinkEncoding && typeof window.LinkEncoding.navigateTo === 'function') {
                    window.LinkEncoding.navigateTo(target);
                } else {
                    window.location.replace(target);
                }
            } catch (_) {
                window.location.replace(target);
            }
        }, 600);
        return false;
    }

    return true;
}

// Export for use in other scripts
window.APP = {
    API,
    Storage,
    Socket,
    showToast,
    validateForm,
    formatDate,
    formatTime,
    clearClientState,
    clearAppCaches,
    resetAuthExpiryHandled,
    setPostLogoutRedirect,
    clearPostLogoutRedirect,
    hasExpiredSessionByInactivity,
    sanitizeExpiredPublicSession,
    consumePostLogoutRedirect,
    checkAuth,
    downloadWithAuth,
    logout,
    isAuthenticated,
    getUserRole,
    requirePageRole,
    sanitize: function (str) {
        if (!str) return '';
        const div = document.createElement('div');
        div.textContent = str;
        // innerHTML leaves quotes alone; callers also use this inside attribute values.
        return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    },
    API_URL,
    openProfile: function () {
        // Try to open edit panel if profile control exists
        if (window.profileControl && typeof window.profileControl.openEditPanel === 'function') {
            window.profileControl.openEditPanel();
        } else if (window.UniversalProfile && typeof window.UniversalProfile.openModal === 'function') {
            window.UniversalProfile.openModal('settingsModal');
            if (typeof window.UniversalProfile.populateSettings === 'function') {
                window.UniversalProfile.populateSettings();
            }
        } else {
            const role = (checkAuth()?.role || 'student').toLowerCase();
            // Whitelist real routes only: an unexpected role must not build a
            // /dashboard/<role>.html URL that does not exist.
            const fallbackPath = role === 'admin'
                ? '/dashboard/admin-settings.html'
                : (role === 'teacher' ? '/dashboard/teacher.html' : '/dashboard/student-personal-info.html');
            this.navigateToDashboard(fallbackPath);
        }
    },
    // Secure navigation to dashboard pages
    navigateToDashboard: function (path) {
        if (!isSafeSameOriginNavigation(path)) return;
        // Create page access token before navigating
        if (window.PageAccessToken && typeof window.PageAccessToken.createPageAccessToken === 'function') {
            window.PageAccessToken.createPageAccessToken(path);
        }
        // Use encoded URL for navigation
        if (window.LinkEncoding && typeof window.LinkEncoding.navigateTo === 'function') {
            window.LinkEncoding.navigateTo(path);
        } else {
            window.location.href = path;
        }
    }
};
