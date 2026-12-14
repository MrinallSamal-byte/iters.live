/**
 * LIVE UPDATES - socket listeners for cross-page realtime feedback.
 *
 * Waits for the shared APP.Socket (created in main.js) and registers
 * listeners for events the server already broadcasts. Shows a toast via the
 * global Toast API and bumps the sidebar notification unread badge.
 * No new UI framework; all dynamic strings are escaped before insertion.
 */
(function () {
    'use strict';

    var UNREAD_KEY = 'iterUnreadNotifications';
    var unread = 0;

    function esc(value) {
        var div = document.createElement('div');
        div.textContent = value == null ? '' : String(value);
        return div.innerHTML;
    }

    // ---------- Unread badge (memory + sessionStorage) ----------
    function loadUnread() {
        try { unread = parseInt(sessionStorage.getItem(UNREAD_KEY), 10) || 0; } catch (e) { unread = 0; }
    }

    function saveUnread() {
        try { sessionStorage.setItem(UNREAD_KEY, String(unread)); } catch (e) { /* private mode */ }
    }

    function hasNotificationCenter() {
        return Boolean(window.notificationCenter && typeof window.notificationCenter.refreshCount === 'function');
    }

    function renderBadge() {
        // notification-center.js owns the authoritative server unread count when present
        if (hasNotificationCenter()) return;
        var bell = document.getElementById('notificationBell');
        if (!bell) return;
        var badge = bell.querySelector('.notification-badge');
        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'notification-badge';
            bell.appendChild(badge);
        }
        badge.textContent = unread > 99 ? '99+' : String(unread);
        badge.style.display = unread > 0 ? 'flex' : 'none';
        bell.classList.toggle('has-unread', unread > 0);
    }

    function incrementUnread() {
        if (hasNotificationCenter()) {
            window.notificationCenter.refreshCount();
            return;
        }
        unread += 1;
        saveUnread();
        renderBadge();
    }

    function clearUnread() {
        if (hasNotificationCenter() || !unread) return;
        unread = 0;
        saveUnread();
        renderBadge();
    }

    loadUnread();
    // Fallback badge when notification-center.js is not present on the page
    (function waitForBell(attempts) {
        if (hasNotificationCenter()) return;
        renderBadge();
        if (document.getElementById('notificationBell') || attempts <= 0) return;
        setTimeout(function () { waitForBell(attempts - 1); }, 500);
    })(20);

    // Clear fallback session badge only when notificationCenter isn't managing server read state
    window.addEventListener('notification-center:opened', clearUnread);

    // ---------- Toasts ----------
    function toast(type, title, message) {
        if (window.Toast && typeof window.Toast.show === 'function') {
            // Toast renders with textContent, so escaping here showed users literal "&amp;" and "&#39;".
            window.Toast.show({ type: type, title: title == null ? '' : String(title), message: message == null ? '' : String(message) });
        }
    }

    function notifyCenterRefresh() {
        // notification-center listens for this event: it refreshes the count
        // and only reloads the list when the panel is open. Calling its
        // loadNotifications() directly fetched the full list (and overwrote
        // the unread count with a possibly stale one) on every socket event.
        window.dispatchEvent(new CustomEvent('notifications:refresh'));
    }

    // ---------- Socket listeners ----------
    // APP.Socket.on (main.js) has no dedup: registering twice doubles every
    // toast/badge bump, so guard against a second register() call. Only mark
    // `registered` after every subscribe succeeds; if a socket.on() throws
    // midway, `registered` stays false and the per-event `subscribed` record
    // lets a later retry add only the missing listeners (no double toasts).
    var registered = false;
    var subscribed = {};
    function register(socket) {
        if (registered) return true;
        if (!socket || typeof socket.on !== 'function') return false;

        function subscribe(eventName, handler) {
            if (subscribed[eventName]) return;
            socket.on(eventName, handler);
            subscribed[eventName] = true;
        }

        try {
            // Events create / register / cancel broadcasts (server/routes/event.routes.js).
            subscribe('events:update', function (payload) {
                var data = payload || {};
                var title = data.title ? String(data.title) : null;
                toast('info', data.count != null ? 'EVENT UPDATED' : 'EVENTS UPDATE',
                    title ? ('Event updated: ' + title + (data.count != null ? ' (' + data.count + ' registered)' : ''))
                        : (data.count != null ? ('Event registrations updated (' + data.count + ' registered).') : 'Event details have changed.'));
                notifyCenterRefresh();
            });

            // Targeted notifications. The server emits 'notification:new' via
            // emitToUser (notification.service.js); notify* are kept for compat
            // but nothing on the server emits them today.
            ['notification:new', 'notifyUser', 'notifyRole', 'notifyDept'].forEach(function (eventName) {
                subscribe(eventName, function (payload) {
                    var data = payload || {};
                    incrementUnread();
                    toast(data.type === 'error' ? 'error' : (data.type === 'success' ? 'success' : 'info'),
                        data.title || 'NOTIFICATION',
                        data.message || data.body || '');
                    notifyCenterRefresh();
                });
            });

            // Chat events (server/services/chat.service.js). Only surface new messages.
            subscribe('new_message', function (payload) {
                var data = payload || {};
                var senderName = data.user_name || data.sender_name || data.userName || '';
                incrementUnread();
                toast('info', senderName ? 'MESSAGE FROM ' + String(senderName).toUpperCase() : 'NEW MESSAGE',
                    data.message || data.text || '');
            });
            subscribe('user_typing', function () { /* presence signal only - no toast */ });
            subscribe('message_history', function () { /* bulk replay - no toast, no badge */ });
        } catch (e) {
            registered = false;
            return false;
        }

        registered = true;
        return true;
    }

    // Wait/poll for APP.socket availability (~10s), skip silently if absent.
    // A failed register() (socket.on threw) leaves registered=false, so keep
    // polling and retry instead of giving up on the live updates.
    var waited = 0;
    (function connect() {
        var socketApi = window.APP && window.APP.Socket;
        if (socketApi && typeof socketApi.on === 'function') {
            // APP.Socket.on queues listeners until the underlying io socket connects.
            if (register(socketApi)) return;
        }
        if (waited >= 10000) return; // silent skip
        waited += 250;
        setTimeout(connect, 250);
    })();
})();
