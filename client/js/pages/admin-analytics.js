// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('admin')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires admin role');
  }
})();

// Admin Analytics Page JavaScript
console.log('Admin Analytics Page Loaded');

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
    let res;
    try {
        res = await APP.API.get('/admin/stats');
    } catch (e) {
        console.error('Error loading admin stats:', e);
        renderStatsError(e);
        return;
    }
    if (!res?.data) { renderStatsError(new Error('Empty response')); return; }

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
        body.innerHTML = items.map(l => `
            <tr>
                <td>${l.created_at || l.timestamp ? new Date(l.created_at || l.timestamp).toLocaleString() : '--'}</td>
                <td>${escapeHtml(l.actor_name || l.user_name || l.user_id || 'System')}</td>
                <td><span class="badge primary">${escapeHtml(l.action)}</span></td>
                <td>${escapeHtml(l.summary || l.details || '--')}</td>
            </tr>
        `).join('') || '<tr><td colspan="4" style="text-align:center; padding: 1.5rem; font-family: \'IBM Plex Mono\', ui-monospace, monospace; letter-spacing: 0.08em; color: var(--text-secondary);">NO ACTIVITY RECORDED</td></tr>';
    }
}

function renderAnalyticsCharts(data) {
    if (!data || !window.Chart) return;

    const isLight = document.body.classList.contains('light-theme');
    const tickColor = isLight ? '#1d1d20' : '#f6f3ee';
    const gridColor = isLight ? 'rgba(29, 29, 32, 0.12)' : 'rgba(255, 255, 255, 0.12)';

    const userCtx = document.getElementById('userChart');
    if (userCtx && window.Chart) {
        const existingUser = typeof Chart.getChart === 'function' ? Chart.getChart(userCtx) : null;
        if (existingUser) existingUser.destroy();
        new Chart(userCtx, {
            type: 'pie',
            data: {
                labels: ['Students', 'Teachers', 'Admins'],
                datasets: [{ data: [data.totalStudents, data.totalTeachers, data.totalAdmins || 0], backgroundColor: ['#6366f1','#22c55e','#f59e0b'], borderWidth: 0 }]
            },
            options: {
                plugins: {
                    legend: { position: 'bottom', labels: { color: tickColor } }
                }
            }
        });
    }

    const deptCtx = document.getElementById('deptChart');
    if (deptCtx && window.Chart) {
        const existingDept = typeof Chart.getChart === 'function' ? Chart.getChart(deptCtx) : null;
        if (existingDept) existingDept.destroy();
        new Chart(deptCtx, {
            type: 'bar',
            data: {
                labels: (data.departments||[]).map(d=>d.name),
                datasets: [{ label: 'Students', data: (data.departments||[]).map(d=>d.total ?? d.count ?? 0), backgroundColor: '#d71921' }]
            },
            options: {
                plugins: { legend: { display: false } },
                scales: {
                    x: { ticks: { color: tickColor }, grid: { display: false } },
                    y: { beginAtZero: true, ticks: { color: tickColor, precision: 0 }, grid: { color: gridColor } }
                }
            }
        });
    }
}

function renderStatsError(error) {
    ['totalFiles','totalAssignments','totalEvents'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = '--';
    });
    const avg = document.getElementById('avgAttendance');
    if (avg) avg.textContent = '--';

    const userCtx = document.getElementById('userChart');
    if (userCtx) userCtx.outerHTML = `<p style="text-align:center; padding: 2rem; font-family: 'IBM Plex Mono', ui-monospace, monospace; letter-spacing: 0.08em; color: var(--text-secondary);">STATS UNAVAILABLE — ${escapeHtml(error.message || 'request failed')}</p>`;
    const deptCtx = document.getElementById('deptChart');
    if (deptCtx) deptCtx.outerHTML = `<p style="text-align:center; padding: 2rem; font-family: 'IBM Plex Mono', ui-monospace, monospace; letter-spacing: 0.08em; color: var(--text-secondary);">DEPARTMENT DATA UNAVAILABLE</p>`;
}

function escapeHtml(value) { // ponytail: tiny local escaper
    return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
