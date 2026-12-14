// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('student')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires student role');
  }
})();

// Student Events Page
(function() {
    'use strict';

    let allEvents = [];
    let currentUser = null;
    let registeredEvents = new Set();
    let currentFilter = 'all';
    let eventsLoadFailed = false;

    function esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    const CATEGORY_ICONS = { competition: '', cultural: '', workshop: '', seminar: '', sports: '', technical: '', general: '' };

    function normalizeEvent(ev) {
        const source = ev || {};
        const participantCount = Number(source.participants ?? source.registration_count ?? 0);
        return {
            ...source,
            date: source.event_date || source.date || null,
            time: source.event_time || source.time || '',
            venue: source.location || source.venue || 'TBA',
            participants: Number.isFinite(participantCount) ? participantCount : 0,
            max_participants: source.max_participants ?? null,
            // The API stores the organizer's display name in created_by_name.
            organizer: source.organizer || source.created_by_name || 'TBA',
            registration_deadline: source.registration_deadline || null,
            registration_open: source.registration_open ?? true
        };
    }

    function showToastSafe(message, type) {
        if (typeof APP !== 'undefined' && typeof APP.showToast === 'function') {
            APP.showToast(message, type);
        } else if (typeof window.showToast === 'function') {
            window.showToast(message, type);
        }
    }

    // Server stores event_date as a plain YYYY-MM-DD calendar date (IST campus
    // clock). Reading it back through `new Date(...)` parses it as UTC midnight
    // and shifts the displayed day in negative-offset time zones.
    function dateOnlyOf(value) {
        if (typeof value !== 'string') return null;
        const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
        if (!match) return null;
        const [, year, month, day] = match;
        const probe = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
        if (probe.getUTCFullYear() !== Number(year)
            || probe.getUTCMonth() !== Number(month) - 1
            || probe.getUTCDate() !== Number(day)) {
            return null;
        }
        return `${year}-${month}-${day}`;
    }

    function todayInIst() {
        return new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    }

    // Mirror of the server's istDateTimeToMs: date + optional HH:MM read as IST.
    function istStartMs(event) {
        if (!event.date) return null;
        const text = String(event.date);
        if (/T\d{2}:\d{2}/.test(text)) {
            const parsed = Date.parse(text);
            return Number.isNaN(parsed) ? null : parsed;
        }
        const dateOnly = dateOnlyOf(text);
        if (!dateOnly) {
            const parsed = Date.parse(text);
            return Number.isNaN(parsed) ? null : parsed;
        }
        const time = /^(\d{1,2}):(\d{2})/.exec(String(event.time || ''));
        const hours = time ? time[1].padStart(2, '0') : '00';
        const minutes = time ? time[2] : '00';
        const parsed = Date.parse(`${dateOnly}T${hours}:${minutes}:00+05:30`);
        return Number.isNaN(parsed) ? null : parsed;
    }

    // Mirror of the server's registration close rules (event-registration
    // service): explicit deadline, or the event start (end of the IST day for
    // date-only events). The server stays authoritative on submit; this only
    // keeps the button state honest before the click.
    function isRegistrationClosed(event) {
        if (event.registration_open === false) return true;
        const deadline = Date.parse(event.registration_deadline || '');
        if (Number.isFinite(deadline) && deadline < Date.now()) return true;
        const startsAt = istStartMs(event);
        if (startsAt !== null) {
            const closesAt = String(event.time || '').trim() ? startsAt : startsAt + 24 * 60 * 60 * 1000;
            if (closesAt < Date.now()) return true;
        }
        return false;
    }

    function isEventToday(event) {
        const dateOnly = dateOnlyOf(event.date);
        return dateOnly !== null && dateOnly === todayInIst();
    }

    function focusRegisterButton(eventId) {
        const grid = document.getElementById('eventsGrid');
        if (!grid) return;
        const btn = [...grid.querySelectorAll('.register-btn')]
            .find(candidate => String(candidate.dataset.eventId) === String(eventId));
        if (btn) btn.focus({ preventScroll: true });
    }


    async function init() {
        await Promise.all([loadUserData(), loadEvents()]);
        setupEventListeners();
        updateStats();
    }

    async function loadUserData() {
        try {
            const token = APP.Storage.get('accessToken');
            
            // Check authentication - use APP if available
            if (typeof APP !== 'undefined') {
                if (!APP.isAuthenticated()) {
                    console.warn('Not authenticated, returning to dashboard');
                    window.location.href = 'student.html';
                    return;
                }
                // Get user from APP
                currentUser = APP.Storage.get('user');
                return;
            }
            
            // Fallback to token check
            if (!token) {
                console.warn('No token, returning to dashboard');
                window.location.href = 'student.html';
                return;
            }

            const apiBase = String((typeof APP !== 'undefined' && APP.API_URL) || '/api').replace(/\/+$/, '');
            const response = await fetch(`${apiBase}/users/me`, {
                headers: {
                    'Authorization': `Bearer ${token}`
                }
            });

            if (!response.ok) throw new Error('Failed to load user data');

            currentUser = await response.json();
        } catch (error) {
            console.error('Error loading user data:', error);
        }
    }

    async function loadEvents() {
        try {
            const token = APP.Storage.get('accessToken');
            const apiBase = String((typeof APP !== 'undefined' && APP.API_URL) || '/api').replace(/\/+$/, '');
            const response = await fetch(`${apiBase}/events`, {
                headers: {
                    'Authorization': `Bearer ${token}`
                }
            });

            if (response.ok) {
                const data = await response.json();
                allEvents = (data.data || []).map(normalizeEvent);
                registeredEvents = new Set(allEvents.filter(e => e.is_registered).map(e => String(e.id)));
                eventsLoadFailed = false;
            } else {
                throw new Error('Failed to load events');
            }
        } catch (error) {
            // Sample events used to appear here (dated 2025, with ids the server does
            // not know), and registering for one failed with "Event not found".
            eventsLoadFailed = true;
            console.error('Could not load events:', error);
            showToastSafe('Could not load events. Please try again later.', 'error');
        }

        displayEvents();
    }

    function setupEventListeners() {
        // Filter chips
        const filterChips = document.querySelectorAll('.filter-chip');
        filterChips.forEach(chip => {
            chip.addEventListener('click', function() {
                filterChips.forEach(c => {
                    c.classList.remove('active');
                    c.setAttribute('aria-pressed', 'false');
                });
                this.classList.add('active');
                this.setAttribute('aria-pressed', 'true');
                currentFilter = this.dataset.category;
                displayEvents();
            });
        });
    }

    function displayEvents() {
        const grid = document.getElementById('eventsGrid');
        if (!grid) return;

        let filteredEvents = allEvents;
        if (currentFilter !== 'all') {
            filteredEvents = allEvents.filter(event =>
                String(event.category || '').trim().toLowerCase() === currentFilter);
        }

        if (filteredEvents.length === 0) {
            // Genuine-empty copy only on a successful load; a failed load gets its own error state.
            const loadFailed = eventsLoadFailed && allEvents.length === 0;
            const message = loadFailed
                ? 'Could not load events. Please try again.'
                : 'No events found in this category.';
            grid.innerHTML = `
                <div class="empty-state">
                    <div class="empty-state-icon" aria-hidden="true"></div>
                    <p role="${loadFailed ? 'alert' : 'status'}">${message}</p>
                </div>
            `;
            return;
        }

        let html = '';
        filteredEvents.forEach(event => {
            const isRegistered = registeredEvents.has(String(event.id)) || Boolean(event.is_registered);
            const isFull = event.max_participants != null && event.participants >= event.max_participants;
            const isClosed = !isRegistered && isRegistrationClosed(event);
            const isToday = isEventToday(event);

            html += `
                <article class="event-card">
                    <div class="event-banner">
                        <span style="font-size: 3rem; z-index: 1;" aria-hidden="true">${esc(event.icon || CATEGORY_ICONS[String(event.category || '').trim().toLowerCase()] || '')}</span>
                        <span class="event-category-badge">${esc(event.category || 'General')}</span>
                    </div>
                    <div class="event-content">
                        <h3 class="event-title">${esc(event.title)}</h3>
                        <div class="event-meta">
                            <div class="event-meta-item">
                                <span>${esc(formatDate(event.date))}${isToday ? ' (Today)' : ''}</span>
                            </div>
                            <div class="event-meta-item">
                                <span>${esc(event.time || 'TBA')}</span>
                            </div>
                            <div class="event-meta-item">
                                <span>${esc(event.venue)}</span>
                            </div>
                            <div class="event-meta-item">
                                <span>${esc(event.organizer)}</span>
                            </div>
                        </div>
                        <div class="event-description">${esc(event.description || 'No description provided.')}</div>
                        <div class="event-footer">
                            <div class="event-participants">
                                <span>${esc(event.participants)}${event.max_participants != null ? '/' + esc(event.max_participants) : ''} registered</span>
                            </div>
                            <button
                                class="register-btn ${isRegistered ? 'registered' : ''}"
                                data-event-id="${esc(event.id)}"
                                ${(!isRegistered && (isClosed || isFull)) ? 'disabled' : ''}
                                title="${isRegistered ? 'Click to cancel your registration' : (isFull || isClosed ? 'Registration is not available' : 'Click to register')}"
                            >
                                ${isRegistered ? '✓ Registered (Cancel)' : (isFull ? 'Full' : (isClosed ? 'Closed' : 'Register'))}
                            </button>
                        </div>
                    </div>
                </article>
            `;
        });

        grid.innerHTML = html;

        // Add event listeners to register/unregister buttons
        const registerButtons = grid.querySelectorAll('.register-btn');
        registerButtons.forEach(btn => {
            btn.addEventListener('click', function() {
                if (this.disabled) return;
                const eventId = this.dataset.eventId;
                if (this.classList.contains('registered')) {
                    handleCancelRegistration(eventId, this);
                } else {
                    handleRegistration(eventId, this);
                }
            });
        });
    }

    function formatDate(dateStr) {
        const dateOnly = dateOnlyOf(dateStr);
        if (dateOnly) {
            // Build from calendar components so the stored day renders as-is
            // in every time zone (no UTC-midnight shift).
            const [year, month, day] = dateOnly.split('-').map(Number);
            return new Date(year, month - 1, day).toLocaleDateString('en-US', {
                month: 'short',
                day: 'numeric',
                year: 'numeric'
            });
        }
        if (!dateStr || (typeof dateStr === 'string' && /^\d{4}-\d{2}-\d{2}/.test(dateStr.trim()))) {
            return 'Date TBA';
        }
        const date = new Date(dateStr);
        return Number.isNaN(date.getTime()) ? 'Date TBA' : date.toLocaleDateString('en-US', {
            month: 'short',
            day: 'numeric',
            year: 'numeric'
        });
    }

    async function handleRegistration(eventId, btn) {
        let httpStatus = 0;
        if (btn) btn.disabled = true;
        try {
            const token = APP.Storage.get('accessToken');
            const apiBase = String((typeof APP !== 'undefined' && APP.API_URL) || '/api').replace(/\/+$/, '');
            const response = await fetch(`${apiBase}/events/${encodeURIComponent(eventId)}/register`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Content-Type': 'application/json'
                }
            });
            httpStatus = response.status;
            const payload = await response.json().catch(() => ({}));

            if (response.ok && payload.success) {
                registeredEvents.add(String(eventId));

                const event = allEvents.find(e => String(e.id) === String(eventId));
                if (event) {
                    const serverCount = Number(payload.data?.registration_count);
                    event.participants = Number.isFinite(serverCount)
                        ? serverCount
                        : Number(event.participants || 0) + 1;
                    event.is_registered = true;
                }

                displayEvents();
                updateStats();
                focusRegisterButton(eventId);
                showToastSafe(payload.message === 'Already registered'
                    ? 'You are already registered for this event.'
                    : 'Successfully registered for event!', 'success');
            } else {
                throw new Error(payload.message || 'Registration failed');
            }
        } catch (error) {
            console.error('Registration error:', error);
            showToastSafe(error.message || 'Failed to register', 'error');
            if ([400, 404, 409].includes(httpStatus)) {
                // Full / closed / gone: reconcile local state with the server.
                await loadEvents();
                updateStats();
                focusRegisterButton(eventId);
            }
        } finally {
            if (btn && btn.isConnected) btn.disabled = false;
        }
    }

    async function handleCancelRegistration(eventId, btn) {
        if (!confirm('Cancel your registration for this event?')) return;
        let httpStatus = 0;
        if (btn) btn.disabled = true;
        try {
            const token = APP.Storage.get('accessToken');
            const apiBase = String((typeof APP !== 'undefined' && APP.API_URL) || '/api').replace(/\/+$/, '');
            const response = await fetch(`${apiBase}/events/${encodeURIComponent(eventId)}/register`, {
                method: 'DELETE',
                headers: {
                    'Authorization': `Bearer ${token}`
                }
            });
            httpStatus = response.status;
            const payload = await response.json().catch(() => ({}));

            if (response.ok && payload.success) {
                registeredEvents.delete(String(eventId));

                const event = allEvents.find(e => String(e.id) === String(eventId));
                if (event) {
                    const serverCount = Number(payload.data?.registration_count);
                    event.participants = Number.isFinite(serverCount)
                        ? serverCount
                        : Math.max(0, Number(event.participants || 0) - 1);
                    // Always clear the flag: displayEvents ORs it with the Set,
                    // so a stale true would resurrect the Registered button.
                    event.is_registered = false;
                }

                displayEvents();
                updateStats();
                focusRegisterButton(eventId);
                showToastSafe('Registration cancelled', 'info');
            } else {
                throw new Error(payload.message || 'Failed to cancel registration');
            }
        } catch (error) {
            console.error('Cancel registration error:', error);
            showToastSafe(error.message || 'Failed to cancel registration', 'error');
            if ([400, 404, 409].includes(httpStatus)) {
                // Not registered / gone on the server: reconcile local state.
                await loadEvents();
                updateStats();
                focusRegisterButton(eventId);
            }
        } finally {
            if (btn && btn.isConnected) btn.disabled = false;
        }
    }

    function updateStats() {
        const totalEventsEl = document.getElementById('totalEvents');
        const registeredEventsEl = document.getElementById('registeredEvents');
        const upcomingEventsEl = document.getElementById('upcomingEvents');
        const todayEventsEl = document.getElementById('todayEvents');

        if (eventsLoadFailed && allEvents.length === 0) {
            // A failed load must not masquerade as "zero events everywhere".
            [totalEventsEl, registeredEventsEl, upcomingEventsEl, todayEventsEl]
                .forEach(el => { if (el) el.textContent = '--'; });
            return;
        }

        if (totalEventsEl) totalEventsEl.textContent = allEvents.length;
        if (registeredEventsEl) registeredEventsEl.textContent = registeredEvents.size;

        const now = Date.now();
        const upcoming = allEvents.filter(e => {
            const startsAt = istStartMs(e);
            return startsAt !== null && startsAt > now;
        }).length;
        if (upcomingEventsEl) upcomingEventsEl.textContent = upcoming;

        const todayCount = allEvents.filter(isEventToday).length;
        if (todayEventsEl) todayEventsEl.textContent = todayCount;
    }

    // Initialize when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
