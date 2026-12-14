// NOTIFICATION CENTER - bell button + dropdown panel backed by /api/notifications.
// Loaded dynamically by universal-sidebar.js.
(function () {
    'use strict';
    // A second evaluation (double script load) would add a second 60s poll,
    // socket listener and window listener feeding a detached el{} reference.
    if (window.notificationCenter && typeof window.notificationCenter.refreshCount === 'function') return;
    let unreadCount = 0;
    let countInFlight = null;
    let loadInFlight = null;
    let panelOpen = false;
    const el = {};
    const GLYPHS = {
        announcement: '\u2691', attendance: '\u2713', marks: '\u25A4', assignment: '\u270E', event: '\u2605',
        success: '\u2713', warning: '\u26A0', error: '\u2715', info: '\u2139'
    };
    function authed() {
        try { return Boolean((window.APP && APP.Storage.get('accessToken')) || localStorage.getItem('accessToken')); }
        catch (e) { return Boolean(localStorage.getItem('accessToken')); }
    }
    function api() { return (window.APP && window.APP.API) ? window.APP.API : null; }
    function esc(value) { const div = document.createElement('div'); div.textContent = value == null ? '' : String(value); return div.innerHTML; }
    // Stored links navigate via location.href / navigateToDashboard, neither of
    // which rejects javascript: or off-origin URLs — allow same-origin paths only.
    function safeLink(link) {
        if (typeof link !== 'string' || !link) return null;
        try {
            const url = new URL(link, window.location.href);
            return url.origin === window.location.origin ? url.pathname + url.search + url.hash : null;
        } catch (e) { return null; }
    }
    function safeType(type) { return GLYPHS[type] ? type : 'info'; }
    function timeAgo(iso) {
        if (Number.isNaN(Date.parse(iso))) return '';
        const secs = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
        if (secs < 60) return 'JUST NOW';
        if (secs < 3600) return Math.floor(secs / 60) + 'M AGO';
        if (secs < 86400) return Math.floor(secs / 3600) + 'H AGO';
        return Math.floor(secs / 86400) + 'D AGO';
    }
    function ensureCss() {
        if (document.querySelector('link[href*="notification-center.css"]')) return;
        const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/css/base/notification-center.css' });
        document.head.appendChild(link);
    }
    function setUnread(count) {
        unreadCount = Math.max(0, Number(count) || 0);
        if (!el.badge) return;
        el.badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount); el.badge.style.display = unreadCount > 0 ? 'flex' : 'none';
    }
    function refreshCount() {
        if (!authed()) return Promise.resolve();
        // Coalesce concurrent callers (60s poll + socket + refresh event):
        // parallel responses can land out of order and clobber a fresher count.
        if (countInFlight) return countInFlight;
        countInFlight = (async () => {
            try {
                const res = await api().get('/notifications/unread-count');
                if (res && res.success) setUnread(res.count);
            } catch (e) { /* badge poll is best-effort */ }
        })().finally(() => { countInFlight = null; });
        return countInFlight;
    }
    function renderItem(notification) {
        const item = document.createElement('div');
        item.className = 'notification-item' + (notification.is_read ? '' : ' unread') + ' notification-type-' + safeType(notification.type);
        item.innerHTML =
            '<div class="notification-icon">' + (GLYPHS[safeType(notification.type)] || GLYPHS.info) + '</div>' +
            '<div class="notification-content"><div class="notification-title">' + esc(notification.title) + '</div>' +
            '<div class="notification-message">' + esc(notification.message) + '</div>' +
            '<div class="notification-time">' + timeAgo(notification.created_at) + '</div></div>' +
            (notification.is_read ? '' : '<span class="unread-indicator">\u25CF</span>');
        item.addEventListener('click', () => onItemClick(notification, item));
        return item;
    }
    function loadNotifications() {
        if (loadInFlight) return loadInFlight;
        loadInFlight = loadNotificationsInner().finally(() => { loadInFlight = null; });
        return loadInFlight;
    }
    async function loadNotificationsInner() {
        if (!authed() || !el.list) return;
        el.list.innerHTML = '<div class="notification-loading"><i>\u2139</i><p>LOADING</p></div>';
        try {
            const res = await api().get('/notifications?pageSize=20');
            if (!res.success) throw new Error(res.error || 'Failed to load notifications');
            setUnread(res.unreadCount || 0);
            const items = res.notifications || [];
            if (!items.length) {
                el.list.innerHTML = '<div class="notification-empty"><i><svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 2h-14z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg></i><p>NO NOTIFICATIONS</p></div>';
                return;
            }
            el.list.innerHTML = '';
            items.forEach((notification) => el.list.appendChild(renderItem(notification)));
        } catch (error) {
            console.error('Notification list error:', error);
            el.list.innerHTML = '<div class="notification-empty"><p>FAILED TO LOAD</p></div>';
        }
    }
    async function markAllRead() {
        try {
            const res = await api().put('/notifications/read-all', {});
            if (!res || res.success === false) throw new Error('Mark all read failed');
        } catch (error) {
            // Do not clear the badge when the server did not mark anything read.
            console.error('Mark all read error:', error);
            refreshCount();
            return;
        }
        setUnread(0);
        if (!el.list) return;
        el.list.querySelectorAll('.notification-item.unread').forEach((item) => item.classList.remove('unread'));
        el.list.querySelectorAll('.unread-indicator').forEach((dot) => dot.remove());
    }
    async function onItemClick(notification, item) {
        if (!notification.is_read) {
            notification.is_read = true;
            item.classList.remove('unread');
            const dot = item.querySelector('.unread-indicator');
            if (dot) dot.remove();
            setUnread(unreadCount - 1);
            try { await api().put('/notifications/' + encodeURIComponent(notification.id) + '/read', {}); } catch (error) { /* non-fatal */ }
        }
        toggle(false);
        const target = safeLink(notification.link);
        if (!target) return;
        if (window.APP && typeof window.APP.navigateToDashboard === 'function') {
            window.APP.navigateToDashboard(target);
        } else {
            window.location.href = target;
        }
    }
    function toggle(force) {
        panelOpen = force === undefined ? !panelOpen : Boolean(force);
        el.panel.classList.toggle('open', panelOpen);
        if (panelOpen) loadNotifications();
    }
    function buildUi() {
        if (document.getElementById('notificationBell') || !document.body) return;
        // Dashboards: the bell goes in the top bar (see app.css), not the sidebar header.
        const header = document.querySelector('.sidebar-header');
        const sidebarToggle = document.getElementById('sidebarToggle');
        el.bell = document.createElement('button');
        el.bell.id = 'notificationBell'; el.bell.type = 'button'; el.bell.className = 'notification-bell';
        el.bell.setAttribute('aria-label', 'Notifications'); el.bell.title = 'Notifications';
        el.bell.innerHTML = '<i><svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 2h-14z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg></i><span class="notification-badge" id="notificationBadge"></span>';
        // Dashboards: the bell lives in the top bar beside the theme toggle and profile, not in the sidebar header.
        document.body.appendChild(el.bell);
        el.badge = el.bell.querySelector('.notification-badge');
        el.panel = document.createElement('div');
        el.panel.className = 'notification-panel';
        el.panel.style.maxHeight = 'min(400px, calc(100vh - 84px))';
        el.panel.innerHTML =
            '<div class="notification-header"><h3>Notifications</h3>' +
            '<div class="notification-actions"><button type="button" class="btn-small" id="markAllReadBtn">MARK ALL READ</button></div></div>' +
            '<div class="notification-list"></div>';
        el.list = el.panel.querySelector('.notification-list');
        document.body.appendChild(el.panel);
        el.bell.addEventListener('click', (event) => { event.stopPropagation(); toggle(); });
        el.panel.addEventListener('click', (event) => event.stopPropagation());
        el.panel.querySelector('#markAllReadBtn').addEventListener('click', markAllRead);
        document.addEventListener('click', () => { if (panelOpen) toggle(false); });
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && panelOpen) toggle(false);
        });
    }
    function init() {
        ensureCss();
        buildUi();
        refreshCount();
        setInterval(refreshCount, 60000);
        try {
            if (window.APP && window.APP.Socket && typeof window.APP.Socket.on === 'function') {
                window.APP.Socket.on('notification:new', (payload) => {
                    if (!payload || payload.is_read) return;
                    setUnread(unreadCount + 1);
                    if (panelOpen) loadNotifications();
                });
            }
        } catch (error) { /* realtime is optional */ }
        window.addEventListener('notifications:refresh', () => {
            refreshCount();
            if (panelOpen) loadNotifications();
        });
    }
    if (!authed()) return;
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
    // Hook consumed by main.js ('announcement:new' handler) and live-updates.js.
    window.notificationCenter = { refresh: loadNotifications, loadNotifications, refreshCount };
})();
