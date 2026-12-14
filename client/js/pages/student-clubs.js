// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('student')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires student role');
  }
})();

// Student Clubs Page
(function() {
    'use strict';

    let allClubs = [];
    let myClubs = new Set();
    let currentUser = null;
    let clubsLoadFailed = false;
    const pendingClubs = new Set();

    // A JS string literal that is safe inside a double-quoted HTML attribute.
    // JSON.stringify alone emits raw double quotes, which end the attribute early
    // and leave the handler as `fn(` (a syntax error), so the button did nothing.
    function jsArg(value) {
        // Keep the original type (numbers stay numbers): handlers compare ids with ===.
        return esc(JSON.stringify(value));
    }

    function esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // Counts from the API are numbers today, but a truthy non-numeric value
    // ("abc") would otherwise render as "NaN members" and poison every total.
    function safeCount(value) {
        const n = Number(value);
        return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
    }

    // A category is display text, not a class list: keep it to one class token
    // so a value like "tech glass-card" cannot smuggle in unrelated classes.
    function cls(value) {
        const token = String(value ?? '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
        return token || 'general';
    }

    // Join/leave return the server's fresh club list; adopt it as truth
    // (membership flags and counts) instead of guessing locally.
    function adoptServerClubs(data) {
        if (!Array.isArray(data)) return false;
        allClubs = data;
        myClubs = new Set(data.filter(c => c && c.joined).map(c => c.id));
        return true;
    }

    function notifyClub(message, type) {
        if (window.APP && typeof window.APP.showToast === 'function') {
            window.APP.showToast(message, type);
        } else if (typeof Toast !== 'undefined' && typeof Toast.show === 'function') {
            Toast.show({ type, message });
        }
    }

    async function init() {
        await Promise.all([loadUserData(), loadClubs()]);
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

    async function loadClubs() {
        // Try to fetch from API
        try {
            const token = APP.Storage.get('accessToken');
            const apiBase = String((typeof APP !== 'undefined' && APP.API_URL) || '/api').replace(/\/+$/, '');
            const response = await fetch(`${apiBase}/clubs`, {
                headers: {
                    'Authorization': `Bearer ${token}`
                }
            });

            if (response.ok) {
                const data = await response.json();
                if (!Array.isArray(data.data)) throw new Error('Malformed clubs payload');
                allClubs = data.data;
                clubsLoadFailed = false;
            } else {
                throw new Error('Failed to load clubs');
            }
        } catch (error) {
            // Sample clubs used to appear here. They had ids the server does not know,
            // so joining one could never work. Show the real (possibly empty) list.
            clubsLoadFailed = true;
            console.error('Could not load clubs:', error);
            if (window.APP && window.APP.showToast) window.APP.showToast('Could not load clubs. Please try again later.', 'error');
        }

        myClubs = new Set(allClubs.filter(c => c.joined).map(c => c.id));

        displayClubs();
        displayMyClubs();
    }

    function displayClubs() {
        const grid = document.getElementById('clubsGrid');
        if (!grid) return;

        if (allClubs.length === 0) {
            // Genuine-empty copy only on a successful load; a failed load gets its own error state.
            grid.innerHTML = `
                <div style="grid-column: 1/-1; text-align: center; padding: 40px;">
                    <p class="loading-text">${clubsLoadFailed ? 'Could not load clubs. Please try again.' : 'No clubs available.'}</p>
                </div>
            `;
            return;
        }

        let html = '';
        allClubs.forEach(club => {
            const isJoined = myClubs.has(club.id);

            html += `
                <div class="club-card">
                    <div class="club-header ${cls(club.category)}">
                        <span style="z-index: 1;">${esc(club.icon || '')}</span>
                    </div>
                    <div class="club-content">
                        <div class="club-name">${esc(club.name)}</div>
                        <div class="club-category">${esc(club.category)}</div>
                        <div class="club-description">${esc(club.description)}</div>
                        <div class="club-stats">
                            <div class="club-stat">
                                <span>${safeCount(club.members)} members</span>
                            </div>
                            <div class="club-stat">
                                <span>${safeCount(club.events)} events</span>
                            </div>
                        </div>
                        <div class="club-footer">
                            <button
                                class="join-btn ${isJoined ? 'joined' : ''}"
                                data-club-id="${esc(club.id)}"
                                ${isJoined ? 'disabled' : ''}
                                onclick="handleClubAction(${jsArg(club.id)}, ${isJoined}, this)"
                            >
                                ${isJoined ? '✓ Joined' : 'Join Club'}
                            </button>
                        </div>
                    </div>
                </div>
            `;
        });

        grid.innerHTML = html;
    }

    function displayMyClubs() {
        const section = document.getElementById('myClubsSection');
        const listEl = document.getElementById('myClubsList');
        
        if (!section || !listEl) return;

        const joinedClubs = allClubs.filter(club => myClubs.has(club.id));

        if (joinedClubs.length === 0) {
            section.style.display = 'none';
            return;
        }

        section.style.display = 'block';

        let html = '';
        joinedClubs.forEach(club => {
            html += `
                <div class="my-club-item">
                    <div class="my-club-icon ${cls(club.category)}">
                        ${esc(club.icon || '')}
                    </div>
                    <div class="my-club-info">
                        <div class="my-club-name">${esc(club.name)}</div>
                        <div class="my-club-role">Member</div>
                    </div>
                    <button class="leave-btn" onclick="handleLeaveClub(${jsArg(club.id)}, this)">
                        Leave
                    </button>
                </div>
            `;
        });

        listEl.innerHTML = html;
    }

    function updateStats() {
        const totalClubsEl = document.getElementById('totalClubs');
        const myClubsCountEl = document.getElementById('myClubsCount');
        const totalMembersEl = document.getElementById('totalMembers');
        const activeClubsEl = document.getElementById('activeClubs');

        // A failed load is unknown, not zero: keep the "--" placeholders rather
        // than claiming there are no clubs/members (genuine empty still shows 0).
        if (clubsLoadFailed) {
            if (totalClubsEl) totalClubsEl.textContent = '--';
            if (myClubsCountEl) myClubsCountEl.textContent = '--';
            if (totalMembersEl) totalMembersEl.textContent = '--';
            if (activeClubsEl) activeClubsEl.textContent = '--';
            return;
        }

        if (totalClubsEl) totalClubsEl.textContent = allClubs.length;
        if (myClubsCountEl) myClubsCountEl.textContent = myClubs.size;

        const totalMembers = allClubs.reduce((sum, club) => sum + safeCount(club.members), 0);
        if (totalMembersEl) totalMembersEl.textContent = totalMembers;
        if (activeClubsEl) activeClubsEl.textContent = allClubs.length;
    }

    // Make functions globally accessible
    window.handleClubAction = async function(clubId, isJoined, btn) {
        if (isJoined || myClubs.has(clubId)) {
            return; // Already joined, do nothing
        }

        // Double-click guard: one in-flight join per club. Without it each click
        // POSTs again (the server write is idempotent) and increments the count
        // again, so the displayed total drifts from the server until reload.
        const pendingKey = String(clubId);
        if (pendingClubs.has(pendingKey)) return;
        pendingClubs.add(pendingKey);
        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Joining…';
        }

        try {
            const token = APP.Storage.get('accessToken');
            const apiBase = String((typeof APP !== 'undefined' && APP.API_URL) || '/api').replace(/\/+$/, '');
            const response = await fetch(`${apiBase}/clubs/${encodeURIComponent(clubId)}/join`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Content-Type': 'application/json'
                }
            });

            if (response.ok) {
                const payload = await response.json().catch(() => null);
                if (!adoptServerClubs(payload && payload.data)) {
                    myClubs.add(clubId);
                    const club = allClubs.find(c => c.id === clubId);
                    if (club) club.members = safeCount(club.members) + 1;
                }
                notifyClub('Successfully joined the club!', 'success');

                displayClubs();
                displayMyClubs();
                updateStats();
            } else {
                throw new Error('Failed to join club');
            }
        } catch (error) {
            console.error('Join club error:', error);
            if (btn && btn.isConnected) {
                btn.disabled = false;
                btn.textContent = 'Join Club';
            }

            // The server did not record the membership, so the page must not claim it
            // did (it used to "join" locally and show success, and the club was gone
            // again after a refresh).
            notifyClub('Could not join the club. Please try again.', 'error');
        } finally {
            pendingClubs.delete(pendingKey);
        }
    };

    window.handleLeaveClub = async function(clubId, btn) {
        if (!btn || !btn.dataset) return;
        if (!btn.dataset.confirming) {
            btn.dataset.confirming = 'true';
            btn.textContent = 'Confirm?';
            setTimeout(() => {
                if (btn.isConnected) {
                    delete btn.dataset.confirming;
                    btn.textContent = 'Leave';
                }
            }, 4000);
            return;
        }
        const pendingKey = String(clubId);
        if (pendingClubs.has(pendingKey)) return;
        pendingClubs.add(pendingKey);
        btn.disabled = true;
        btn.textContent = 'Leaving…';

        try {
            const token = APP.Storage.get('accessToken');
            const apiBase = String((typeof APP !== 'undefined' && APP.API_URL) || '/api').replace(/\/+$/, '');
            const response = await fetch(`${apiBase}/clubs/${encodeURIComponent(clubId)}/leave`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Content-Type': 'application/json'
                }
            });

            if (response.ok) {
                const payload = await response.json().catch(() => null);
                if (!adoptServerClubs(payload && payload.data)) {
                    myClubs.delete(clubId);
                    const club = allClubs.find(c => c.id === clubId);
                    if (club) club.members = Math.max(0, safeCount(club.members) - 1);
                }
                notifyClub('Left the club', 'info');

                displayClubs();
                displayMyClubs();
                updateStats();
            } else {
                throw new Error('Failed to leave club');
            }
        } catch (error) {
            console.error('Leave club error:', error);
            btn.disabled = false;
            // Back to the un-armed state: a retry must confirm again rather than
            // acting on a stale "Confirm?" left over from the failed attempt.
            delete btn.dataset.confirming;
            btn.textContent = 'Leave';
            notifyClub('Could not leave the club. Please try again.', 'error');
        } finally {
            pendingClubs.delete(pendingKey);
        }
    };

    // Initialize when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
