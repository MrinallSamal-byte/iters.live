// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('admin')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires admin role');
  }
})();

// Admin Analytics Page JavaScript

document.addEventListener('DOMContentLoaded', () => {
    loadAnalytics();
});

// D1: charts bake tick/grid colors at creation; re-render from cached stats
// when main.js flips the theme (no fetch). No-op until stats have loaded.
let cachedStatsData = null;
window.addEventListener('app:themechange', () => {
    if (cachedStatsData) renderAnalyticsCharts(cachedStatsData);
});

async function loadAnalytics() {
    let res = null;
    let statsError = null;
    try {
        res = await APP.API.get('/admin/stats');
    } catch (e) {
        statsError = e;
    }
    if (!res?.data) {
        if (!statsError) statsError = new Error('Empty response');
        console.error('Error loading admin stats:', statsError);
        renderStatsError(statsError);
        // No return: the activity log below still loads on its own, so a
        // stats failure must not leave it stuck on "Loading…".
    } else {
        const ids = ['totalFiles','totalAssignments','totalEvents','avgAttendance'];
        const map = {
            totalFiles: res.data.totalFiles,
            totalAssignments: res.data.totalAssignments,
            totalEvents: res.data.totalEvents,
            avgAttendance: (res.data.avgAttendance === null || res.data.avgAttendance === undefined) ? '—' : res.data.avgAttendance + '%'
        };
        ids.forEach(id => { const el = document.getElementById(id); if (el) el.textContent = map[id] ?? '--'; });

        cachedStatsData = res.data;
        renderAnalyticsCharts(res.data);
    }

    // Activity log
    const body = document.getElementById('activityLogBody');
    if (body) {
        let logRes;
        try { logRes = await APP.API.get('/admin/activity-log?limit=20'); }
        catch (e) {
            console.error('Error loading activity log:', e);
            body.innerHTML = '<tr><td colspan="4" style="text-align:center; padding: 1.5rem; font-family: \'IBM Plex Mono\', ui-monospace, monospace; letter-spacing: 0.08em; color: var(--text-secondary);">ACTIVITY UNAVAILABLE</td></tr>';
            return;
        }
        const items = logRes?.data || [];
        // Server resolves user_name from the users lookup (falling back to the
        // stored actor_name), so prefer it over the possibly stale stored name.
        body.innerHTML = items.map(l => `
            <tr>
                <td>${formatLogTime(l.created_at || l.timestamp)}</td>
                <td>${escapeHtml(l.user_name || l.actor_name || l.user_id || 'System')}</td>
                <td><span class="badge primary">${escapeHtml(l.action)}</span></td>
                <td>${escapeHtml(l.summary || l.details || '--')}</td>
            </tr>
        `).join('') || '<tr><td colspan="4" style="text-align:center; padding: 1.5rem; font-family: \'IBM Plex Mono\', ui-monospace, monospace; letter-spacing: 0.08em; color: var(--text-secondary);">NO ACTIVITY RECORDED</td></tr>';
    }
}

function renderAnalyticsCharts(data) {
    if (!data) return;

    const userCtx = document.getElementById('userChart');
    const deptCtx = document.getElementById('deptChart');

    if (!window.Chart) {
        if (userCtx) showChartMessage(userCtx, 'CHART UNAVAILABLE');
        if (deptCtx) showChartMessage(deptCtx, 'CHART UNAVAILABLE');
        return;
    }

    const isLight = document.body.classList.contains('light-theme');
    const tickColor = isLight ? '#1d1d20' : '#f6f3ee';
    const gridColor = isLight ? 'rgba(29, 29, 32, 0.12)' : 'rgba(255, 255, 255, 0.12)';

    if (userCtx) {
        const students = data.totalStudents || 0;
        const teachers = data.totalTeachers || 0;
        const admins = data.totalAdmins || 0;
        userCtx.setAttribute('aria-label', `User distribution: ${students} students, ${teachers} teachers, ${admins} admins`);
        destroyChart(userCtx);
        if (students === 0 && teachers === 0 && admins === 0) {
            showChartMessage(userCtx, 'No user data yet');
        } else {
            clearChartMessage(userCtx);
            new Chart(userCtx, {
                type: 'doughnut',
                data: {
                    labels: ['Students', 'Teachers', 'Admins'],
                    datasets: [{
                        data: [students, teachers, admins],
                        backgroundColor: ['#d71921', isLight ? '#3d6b82' : '#78b0cf', isLight ? '#665f5a' : '#b7afa8'],
                        borderColor: isLight ? '#ede9e6' : '#1b1716',
                        borderWidth: 3,
                        hoverOffset: 4
                    }]
                },
                options: {
                    cutout: '68%',
                    plugins: {
                        legend: {
                            position: 'bottom',
                            labels: {
                                color: tickColor,
                                usePointStyle: true,
                                pointStyle: 'circle',
                                boxWidth: 8,
                                boxHeight: 8,
                                padding: 18,
                                font: { family: 'IBM Plex Mono, monospace', size: 11 }
                            }
                        }
                    },
                    layout: { padding: { bottom: 8 } }
                }
            });
        }
    }

    if (deptCtx) {
        const departments = data.departments || [];
        // /admin/stats counts every user per department (all roles), so the
        // series is "Users", not students only.
        deptCtx.setAttribute('aria-label', departments.length
            ? `Users by department: ${departments.map(d => `${d.name} ${d.total ?? d.count ?? 0}`).join(', ')}`
            : 'Users by department: no department data');
        destroyChart(deptCtx);
        if (!departments.length) {
            showChartMessage(deptCtx, 'No department data yet');
        } else {
            clearChartMessage(deptCtx);
            new Chart(deptCtx, {
                type: 'bar',
                data: {
                    labels: departments.map(d=>d.name),
                    datasets: [{ label: 'Users', data: departments.map(d=>d.total ?? d.count ?? 0), backgroundColor: '#d71921', borderRadius: 2, maxBarThickness: 48 }]
                },
                options: {
                    plugins: { legend: { display: false } },
                    scales: {
                        x: { ticks: { color: tickColor, font: { family: 'IBM Plex Mono, monospace', size: 11 } }, grid: { display: false }, border: { color: gridColor } },
                        y: { beginAtZero: true, ticks: { color: tickColor, precision: 0, font: { family: 'IBM Plex Mono, monospace', size: 11 } }, grid: { color: gridColor }, border: { display: false } }
                    }
                }
            });
        }
    }
}

function destroyChart(canvas) {
    if (typeof Chart === 'undefined' || typeof Chart.getChart !== 'function') return;
    const existing = Chart.getChart(canvas);
    if (existing) existing.destroy();
}

// Hide the canvas and show a message in its wrapper (the admin.js pattern).
// The canvas element itself is kept, unlike the old outerHTML replacement.
function showChartMessage(canvas, text) {
    const wrapper = canvas.parentElement;
    if (!wrapper) return;
    canvas.style.display = 'none';
    const existingMsg = wrapper.querySelector('.chart-empty-state');
    if (existingMsg) { existingMsg.textContent = text; return; }
    const msg = document.createElement('div');
    msg.className = 'chart-empty-state';
    msg.style.cssText = 'display:flex;align-items:center;justify-content:center;height:100%;min-height:200px;text-align:center;padding:2rem;color:var(--text-secondary);font-size:0.85rem;';
    msg.textContent = text;
    wrapper.appendChild(msg);
}

function clearChartMessage(canvas) {
    canvas.parentElement?.querySelector('.chart-empty-state')?.remove();
    canvas.style.display = '';
}

function formatLogTime(value) {
    const date = value ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime()) ? escapeHtml(date.toLocaleString()) : '--';
}

function renderStatsError(error) {
    ['totalFiles','totalAssignments','totalEvents'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = '--';
    });
    const avg = document.getElementById('avgAttendance');
    if (avg) avg.textContent = '--';

    const userCtx = document.getElementById('userChart');
    if (userCtx) { destroyChart(userCtx); showChartMessage(userCtx, `STATS UNAVAILABLE — ${error.message || 'request failed'}`); }
    const deptCtx = document.getElementById('deptChart');
    if (deptCtx) { destroyChart(deptCtx); showChartMessage(deptCtx, 'DEPARTMENT DATA UNAVAILABLE'); }
}

function escapeHtml(value) { // ponytail: tiny local escaper
    return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
