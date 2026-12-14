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

            const response = await fetch('/api/users/me', {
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
            const response = await fetch('/api/clubs', {
                headers: {
                    'Authorization': `Bearer ${token}`
                }
            });

            if (response.ok) {
                const data = await response.json();
                allClubs = data.data || [];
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
                    <div class="club-header ${esc(club.category)}">
                        <span style="z-index: 1;">${esc(club.icon || '')}</span>
                    </div>
                    <div class="club-content">
                        <div class="club-name">${esc(club.name)}</div>
                        <div class="club-category">${esc(club.category)}</div>
                        <div class="club-description">${esc(club.description)}</div>
                        <div class="club-stats">
                            <div class="club-stat">
                                <span>${esc(Number(club.members || 0))} members</span>
                            </div>
                            <div class="club-stat">
                                <span>${esc(Number(club.events || 0))} events</span>
                            </div>
                        </div>
                        <div class="club-footer">
                            <button 
                                class="join-btn ${isJoined ? 'joined' : ''}" 
                                data-club-id="${esc(club.id)}"
                                onclick="handleClubAction(${jsArg(club.id)}, ${isJoined})"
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
                    <div class="my-club-icon ${esc(club.category)}">
                        ${esc(club.icon || '')}
                    </div>
                    <div class="my-club-info">
                        <div class="my-club-name">${esc(club.name)}</div>
                        <div class="my-club-role">Member since ${new Date().getFullYear()}</div>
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

        if (totalClubsEl) totalClubsEl.textContent = allClubs.length;
        if (myClubsCountEl) myClubsCountEl.textContent = myClubs.size;
        
        const totalMembers = allClubs.reduce((sum, club) => sum + Number(club.members || 0), 0);
        if (totalMembersEl) totalMembersEl.textContent = totalMembers;
        if (activeClubsEl) activeClubsEl.textContent = allClubs.length;
    }

    // Make functions globally accessible
    window.handleClubAction = async function(clubId, isJoined) {
        if (isJoined) {
            return; // Already joined, do nothing
        }

        try {
            const token = APP.Storage.get('accessToken');
            const response = await fetch(`/api/clubs/${encodeURIComponent(clubId)}/join`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Content-Type': 'application/json'
                }
            });

            if (response.ok) {
                myClubs.add(clubId);
                notifyClub('Successfully joined the club!', 'success');
                
                // Update member count
                const club = allClubs.find(c => c.id === clubId);
                if (club) {
                    club.members = Number(club.members || 0) + 1;
                }
                
                displayClubs();
                displayMyClubs();
                updateStats();
            } else {
                throw new Error('Failed to join club');
            }
        } catch (error) {
            console.error('Join club error:', error);

            // The server did not record the membership, so the page must not claim it
            // did (it used to "join" locally and show success, and the club was gone
            // again after a refresh).
            notifyClub('Could not join the club. Please try again.', 'error');
        }
    };

    window.handleLeaveClub = async function(clubId, btn) {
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
        btn.disabled = true;

        try {
            const token = APP.Storage.get('accessToken');
            const response = await fetch(`/api/clubs/${encodeURIComponent(clubId)}/leave`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Content-Type': 'application/json'
                }
            });

            if (response.ok) {
                myClubs.delete(clubId);
                notifyClub('Left the club', 'info');

                // Update member count (same guard as the join increment above)
                const club = allClubs.find(c => c.id === clubId);
                if (club) {
                    club.members = Math.max(0, Number(club.members || 0) - 1);
                }
                
                displayClubs();
                displayMyClubs();
                updateStats();
            } else {
                throw new Error('Failed to leave club');
            }
        } catch (error) {
            console.error('Leave club error:', error);
            btn.disabled = false;
            notifyClub('Could not leave the club. Please try again.', 'error');
        }
    };

    // Initialize when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
