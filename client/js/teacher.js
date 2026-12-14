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

  // Client-side cache TTL aligned with the server /stats analytics cache
  // (60s) so a return visit does not keep burying fresh numbers for 5 minutes.
  const CACHE_TTL = 60 * 1000;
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
      loadPendingSubmissions(),
      loadAtRiskStudents()
    ]);

    // Update stats as soon as data is available
    const stats = statsResult.stats || {};
    const trend = Array.isArray(stats.attendanceTrend) ? stats.attendanceTrend : [];
    const distribution = Array.isArray(stats.gradeDistribution) ? stats.gradeDistribution : [];
    // The server reports 0 for both "no data" and a genuine 0 average; a
    // zero with underlying rows is a real measurement, without them it is not.
    const hasAttendance = trend.length > 0;
    const hasMarks = distribution.some((row) => row && row.count > 0);
    setText('totalStudents', stats.totalStudents ?? '\u2014');
    setText('avgAttendance', stats.avgAttendance != null && (stats.avgAttendance !== 0 || hasAttendance) ? stats.avgAttendance + '%' : '\u2014');
    setText('pendingSubmissions', stats.pendingSubmissions ?? '\u2014');
    setText('classAverage', stats.classAverage != null && (stats.classAverage !== 0 || hasMarks) ? stats.classAverage + '%' : '\u2014');

    // Render charts with real data (empty arrays -> empty state)
    renderAttendanceChart(trend, !statsResult.ok);
    renderPerformanceChart(distribution, !statsResult.ok);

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

  function showChartEmptyState(canvas, label){
    const wrapper = canvas.parentElement;
    if (!wrapper) return;
    canvas.style.display = 'none';
    let msg = wrapper.querySelector('.chart-empty-state');
    if (!msg) {
      msg = document.createElement('div');
      msg.className = 'chart-empty-state';
      msg.style.cssText = 'display:flex;align-items:center;justify-content:center;height:100%;color:var(--text-secondary);font-size:0.85rem;';
      wrapper.appendChild(msg);
    }
    msg.textContent = label || '// No data yet';
  }

  function clearChartEmptyState(canvas){
    const wrapper = canvas.parentElement;
    if (!wrapper) return;
    const msg = wrapper.querySelector('.chart-empty-state');
    if (msg) msg.remove();
    canvas.style.display = '';
  }

  // Last rendered inputs, re-rendered on app:themechange so tick/grid colours
  // baked at creation follow the theme (main.js toggles body.light-theme and
  // dispatches the event first; render* destroy/recreate the charts).
  let lastAttendanceTrend = null;
  let lastAttendanceLoadFailed = false;
  let lastGradeDistribution = null;
  let lastPerformanceLoadFailed = false;

  window.addEventListener('app:themechange', () => {
    if (lastAttendanceTrend !== null) renderAttendanceChart(lastAttendanceTrend, lastAttendanceLoadFailed);
    if (lastGradeDistribution !== null) renderPerformanceChart(lastGradeDistribution, lastPerformanceLoadFailed);
  });

  function isLightTheme() {
    return document.body.classList.contains('light-theme');
  }

  function chartTextColor() {
    return isLightTheme() ? '#1d1d20' : '#f6f3ee';
  }

  function chartGridColor() {
    return isLightTheme() ? 'rgba(29, 29, 32, 0.12)' : 'rgba(255, 255, 255, 0.12)';
  }

  function renderAttendanceChart(trend, loadFailed){
    const el = document.getElementById('attendanceChart');
    if (!el) return;

    const rows = Array.isArray(trend) ? trend : [];
    lastAttendanceTrend = rows;
    lastAttendanceLoadFailed = !!loadFailed;
    if (typeof Chart === 'undefined') {
      showChartEmptyState(el, '// Chart unavailable');
      return;
    }
    if (rows.length === 0) {
      showChartEmptyState(el, loadFailed ? '// Data unavailable' : '// No data yet');
      return;
    }

    clearChartEmptyState(el);
    try {
      const existing = typeof Chart.getChart === 'function' ? Chart.getChart(el) : null;
      if (existing) existing.destroy();
      new Chart(el, {
        type: 'line',
        data: {
          labels: rows.map((row) => {
            const d = new Date(row.date);
            // Month/day, not weekday: the last 7 recorded days can span weeks,
            // where weekday-only labels repeat identically.
            return Number.isNaN(d.getTime()) ? row.date : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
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
      showChartEmptyState(el, '// Chart unavailable');
    }
  }

  function renderPerformanceChart(distribution, loadFailed){
    const el = document.getElementById('performanceChart');
    if (!el) return;

    const rows = Array.isArray(distribution) ? distribution : [];
    lastGradeDistribution = rows;
    lastPerformanceLoadFailed = !!loadFailed;
    if (typeof Chart === 'undefined') {
      showChartEmptyState(el, '// Chart unavailable');
      return;
    }
    if (rows.length === 0 || rows.every((row) => !row || !(row.count > 0))) {
      showChartEmptyState(el, loadFailed ? '// Data unavailable' : '// No data yet');
      return;
    }

    clearChartEmptyState(el);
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
      showChartEmptyState(el, '// Chart unavailable');
    }
  }

  // "Students need attention" widget: department students below the
  // attendance threshold (server worst-first, capped at 50), rendered with
  // textContent only — student names/regs are untrusted stored data.
  // Loaded/discarded independently: a failure here shows its own error
  // state and must never break the stats/submissions above.
  async function loadAtRiskStudents(){
    const list = document.getElementById('atRiskList');
    if (!list) return;

    try {
      let payload = dataCache.get('atRisk');
      if (!payload) {
        payload = await APP.API.get('/teacher/at-risk');
        if (!payload || payload.success === false) throw new Error('At-risk load failed');
        dataCache.set('atRisk', payload);
      }
      renderAtRiskStudents(payload);
    } catch(_) {
      setAtRiskCount('--');
      renderAtRiskMessage(
        'Students need attention unavailable',
        'Attendance data could not be loaded \u2014 please try again later.'
      );
    }
  }

  function setAtRiskCount(txt){
    const el = document.getElementById('atRiskCount');
    if (el) el.textContent = txt;
  }

  function renderAtRiskMessage(label, hint){
    const list = document.getElementById('atRiskList');
    if (!list) return;
    list.className = 'empty-state-inline';
    list.replaceChildren();
    const labelEl = document.createElement('span');
    labelEl.className = 'empty-state-label';
    labelEl.textContent = label;
    list.appendChild(labelEl);
    if (hint) {
      const hintEl = document.createElement('span');
      hintEl.className = 'empty-state-hint';
      hintEl.textContent = hint;
      list.appendChild(hintEl);
    }
  }

  function renderAtRiskStudents(payload){
    const list = document.getElementById('atRiskList');
    if (!list) return;

    const rows = payload && Array.isArray(payload.data) ? payload.data : [];
    const parsedThreshold = Number(payload && payload.threshold);
    const threshold = Number.isFinite(parsedThreshold) && parsedThreshold > 0 ? parsedThreshold : 75;

    if (payload && payload.reason) {
      setAtRiskCount('0');
      renderAtRiskMessage(
        'No department on record',
        'Students need attention is available once a department is set on your teacher account.'
      );
      return;
    }

    if (rows.length === 0) {
      setAtRiskCount('0');
      renderAtRiskMessage(
        `No students below ${threshold}% attendance`,
        'Everyone in your department is meeting the attendance requirement.'
      );
      return;
    }

    setAtRiskCount(String(rows.length));
    list.className = 'schedule-list';
    list.replaceChildren();
    rows.forEach((row) => {
      const present = Number(row.present) || 0;
      const total = Number(row.total) || 0;
      const percent = Number(row.attendancePercent);
      const missed = Math.max(0, total - present);

      const item = document.createElement('div');
      item.className = 'schedule-item';

      const percentEl = document.createElement('div');
      percentEl.className = 'schedule-time';
      percentEl.textContent = Number.isFinite(percent) ? `${percent.toFixed(1)}%` : '--%';

      const details = document.createElement('div');
      details.className = 'schedule-details';

      const nameEl = document.createElement('div');
      nameEl.className = 'schedule-subject';
      nameEl.textContent = row.name || row.reg || row.id || 'Student';

      const infoEl = document.createElement('div');
      infoEl.className = 'schedule-info';
      const regPart = row.reg ? `${row.reg} \u00b7 ` : '';
      infoEl.textContent = `${regPart}${missed} class${missed === 1 ? '' : 'es'} missed \u00b7 ${present}/${total} attended`;

      details.appendChild(nameEl);
      details.appendChild(infoEl);
      item.appendChild(percentEl);
      item.appendChild(details);
      list.appendChild(item);
    });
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
        // Missing/invalid submitted_at (server sends null) must not render as
        // the epoch ("Jan 1" for new Date(null)) or "Invalid Date".
        const parsedDate = s.submitted_at ? new Date(s.submitted_at) : null;
        const dateStr = parsedDate && !Number.isNaN(parsedDate.getTime())
          ? parsedDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
          : '\u2014';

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
