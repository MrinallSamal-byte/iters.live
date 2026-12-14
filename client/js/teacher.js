(function(){
  'use strict';

  // Auth check
  if (typeof APP === 'undefined' || !APP.isAuthenticated() || APP.getUserRole() !== 'teacher') {
    try { 
      // Use encoded URL for navigation
      if (window.LinkEncoding && typeof window.LinkEncoding.navigateTo === 'function') {
        window.LinkEncoding.navigateTo('/login.html');
      } else {
        window.location.href = '/login.html';
      }
    } catch(_) {}
    return;
  }
  
  const user = APP.Storage.get('user') || {};

  // Client-side cache with TTL (5 minutes)
  const CACHE_TTL = 5 * 60 * 1000;
  const dataCache = {
    get(key) {
      try {
        const cached = sessionStorage.getItem(`teacher_${key}`);
        if (cached) {
          const { data, timestamp } = JSON.parse(cached);
          if (Date.now() - timestamp < CACHE_TTL) {
            return data;
          }
          sessionStorage.removeItem(`teacher_${key}`);
        }
      } catch (_) {}
      return null;
    },
    set(key, data) {
      try {
        sessionStorage.setItem(`teacher_${key}`, JSON.stringify({
          data,
          timestamp: Date.now()
        }));
      } catch (_) {}
    }
  };

  document.addEventListener('DOMContentLoaded', init);

  async function init(){
    // Welcome name - immediate
    const nameEl = document.getElementById('teacherName');
    if (nameEl) nameEl.textContent = user.name || 'Teacher';

    // Load all data in parallel for faster loading
    const [statsResult] = await Promise.all([
      getTeacherStats(),
      loadPendingSubmissions()
    ]);

    // Update stats as soon as data is available
    const stats = statsResult.stats || {};
    setText('totalStudents', stats.totalStudents ?? '\u2014');
    setText('avgAttendance', stats.avgAttendance != null ? stats.avgAttendance + '%' : '\u2014');
    setText('pendingSubmissions', stats.pendingSubmissions ?? '\u2014');
    setText('classAverage', stats.classAverage != null ? stats.classAverage + '%' : '\u2014');

    // Render charts with real data (empty arrays -> empty state)
    renderAttendanceChart(stats.attendanceTrend);
    renderPerformanceChart(stats.gradeDistribution);

    if (!statsResult.ok) {
      showConnectHint('totalStudents', '/dashboard/teacher-students.html', 'Connect: Students \u2192');
      showConnectHint('avgAttendance', '/dashboard/teacher-attendance.html', 'Connect: Attendance \u2192');
    }
  }

  function showConnectHint(statId, href, label){
    const el = document.getElementById(statId);
    if (!el || !el.parentElement) return;
    if (el.parentElement.querySelector('.stat-connect-hint')) return;
    const link = document.createElement('a');
    link.className = 'stat-connect-hint';
    link.href = href;
    link.textContent = label;
    link.style.cssText = 'display:inline-block;margin-top:0.35rem;font-size:0.72rem;color:var(--text-secondary);text-decoration:underline dotted;';
    el.parentElement.appendChild(link);
  }

  function setText(id, txt){ 
    const el = document.getElementById(id); 
    if (el) el.textContent = txt; 
  }

  async function getTeacherStats(){
    // Check cache first
    const cached = dataCache.get('stats');
    if (cached) return { stats: cached, ok: true };

    try {
      const r = await APP.API.get('/teacher/stats');
      const stats = r.stats || {};
      dataCache.set('stats', stats);
      return { stats, ok: true };
    } catch(_) {
      return { stats: {}, ok: false };
    }
  }

  function showChartEmptyState(canvas){
    const wrapper = canvas.parentElement;
    if (!wrapper || wrapper.querySelector('.chart-empty-state')) return;
    canvas.style.display = 'none';
    const msg = document.createElement('div');
    msg.className = 'chart-empty-state';
    msg.style.cssText = 'display:flex;align-items:center;justify-content:center;height:100%;color:var(--text-secondary);font-size:0.85rem;';
    msg.textContent = '// No data yet';
    wrapper.appendChild(msg);
  }

  function isLightTheme() {
    return document.body.classList.contains('light-theme');
  }

  function chartTextColor() {
    return isLightTheme() ? '#1d1d20' : '#f6f3ee';
  }

  function chartGridColor() {
    return isLightTheme() ? 'rgba(29, 29, 32, 0.12)' : 'rgba(255, 255, 255, 0.12)';
  }

  function renderAttendanceChart(trend){
    const el = document.getElementById('attendanceChart');
    if (!el || typeof Chart === 'undefined') return;

    const rows = Array.isArray(trend) ? trend : [];
    if (rows.length === 0) {
      showChartEmptyState(el);
      return;
    }

    try {
      const existing = typeof Chart.getChart === 'function' ? Chart.getChart(el) : null;
      if (existing) existing.destroy();
      new Chart(el, {
        type: 'line',
        data: {
          labels: rows.map((row) => {
            const d = new Date(row.date);
            return Number.isNaN(d.getTime()) ? row.date : d.toLocaleDateString('en-US', { weekday: 'short' });
          }),
          datasets: [{
            label: 'Attendance %',
            data: rows.map((row) => row.percent ?? 0),
            borderColor: '#d71921',
            backgroundColor: 'rgba(215, 25, 33, 0.12)',
            tension: 0.4,
            fill: true
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false }
          },
          scales: {
            y: { 
              beginAtZero: true, 
              max: 100,
              ticks: { color: chartTextColor() },
              grid: { color: chartGridColor() }
            },
            x: {
              ticks: { color: chartTextColor() },
              grid: { display: false }
            }
          }
        }
      });
    } catch(err) {
      console.error('Chart error:', err);
    }
  }

  function renderPerformanceChart(distribution){
    const el = document.getElementById('performanceChart');
    if (!el || typeof Chart === 'undefined') return;

    const rows = Array.isArray(distribution) ? distribution : [];
    if (rows.length === 0 || rows.every((row) => !(row.count > 0))) {
      showChartEmptyState(el);
      return;
    }

    try {
      const existing = typeof Chart.getChart === 'function' ? Chart.getChart(el) : null;
      if (existing) existing.destroy();
      new Chart(el, {
        type: 'bar',
        data: {
          labels: rows.map((row) => row.grade),
          datasets: [{
            label: 'Students',
            data: rows.map((row) => row.count),
            backgroundColor: [
              '#22c55e', '#3b82f6', '#f59e0b', 
              '#ef4444', '#6b7280', '#94a3b8', '#64748b'
            ],
            borderRadius: 2
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false }
          },
          scales: {
            y: { 
              beginAtZero: true,
              ticks: { color: chartTextColor() },
              grid: { color: chartGridColor() }
            },
            x: {
              ticks: { color: chartTextColor() },
              grid: { display: false }
            }
          }
        }
      });
    } catch(err) {
      console.error('Chart error:', err);
    }
  }

  async function loadPendingSubmissions(){
    const tbody = document.getElementById('submissionsTableBody');
    const countBadge = document.getElementById('submissionCount');
    if (!tbody) return;

    try {
      const response = await APP.API.get('/teacher/submissions?status=pending');
      const submissions = response.data || [];

      if (countBadge) countBadge.textContent = submissions.length;

      if (submissions.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding: 2rem; color: var(--text-secondary);">No pending submissions</td></tr>';
        return;
      }

      tbody.innerHTML = submissions.map(s => {
        const date = new Date(s.submitted_at);
        const dateStr = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

        return `
          <tr>
            <td><strong>${escapeHtml(s.assignment_title)}</strong></td>
            <td>
              <div>${escapeHtml(s.student_name)}</div>
              <div style="font-size: 0.85rem; color: var(--text-secondary);">${escapeHtml(s.student_reg)}</div>
            </td>
            <td>${escapeHtml(s.subject || '—')}</td>
            <td>${dateStr}</td>
            <td>
              <button type="button" class="btn-small btn-primary" onclick="gradeSubmission('${jsId(s.assignment_id)}', '${jsId(s.student_id)}')">
                Grade
              </button>
            </td>
          </tr>
        `;
      }).join('');

    } catch(err) {
      console.error('Error loading submissions:', err);
      if (countBadge) countBadge.textContent = '--';
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding: 2rem; color: var(--text-secondary);">Submissions unavailable - please try again later.</td></tr>';
    }
  }

  function escapeHtml(value){
    return String(value ?? '').replace(/[&<>"']/g, (ch) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[ch]
    ));
  }

  // For onclick="fn('${...}')" contexts: escapeHtml's &#39; is decoded back to
  // a quote by the HTML parser before the JS runs, so it cannot protect a
  // JS string literal. Escape for the JS string first, then the attribute.
  function jsId(value){
    return String(value ?? '').replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  }

  // Navigate directly to the assignments grading workspace
  window.gradeSubmission = function(assignmentId, studentId) {
    const params = new URLSearchParams();
    if (assignmentId) params.set('assignment', assignmentId);
    if (studentId) params.set('student', studentId);
    const target = `/dashboard/teacher-assignments.html${params.toString() ? '?' + params.toString() : ''}`;
    if (window.APP && typeof window.APP.navigateToDashboard === 'function') {
      window.APP.navigateToDashboard(target);
    } else {
      window.location.href = target;
    }
  };

})();
