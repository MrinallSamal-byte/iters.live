// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('student')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires student role');
  }
})();

(function () {
  'use strict';

  // Auth check
  if (typeof APP === 'undefined' || !APP.isAuthenticated() || APP.getUserRole() !== 'student') {
    try { window.location.href = '/login.html'; } catch (_) { }
    return;
  }
  const user = APP.Storage.get('user') || {};

  // Client-side cache with TTL (5 minutes)
  const CACHE_TTL = 5 * 60 * 1000;
  // Auto-refresh interval (120 seconds - balances freshness with performance)
  const AUTO_REFRESH_INTERVAL = 120000;
  let autoRefreshTimer = null;
  let lastChartsRefreshAt = Date.now();
  let cacheBadgeShown = false;
  const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  let deadlineFailures = 0;
  let deadlineRetryLink = null;
  // Per-batch load-failure token (X3): each refresh batch captures its own
  // `{ generation, failed }` object. Widget getters record failures only on
  // the token passed in from their batch, and that batch's setStat /
  // markChartEmpty calls read only that token -- never module-level state.
  // So a 120s auto-refresh overlapping a slow batch cannot reset or leak
  // failure state into the other batch's CTA gating. `generation` identifies
  // the newest batch: a superseded (stale) batch skips its DOM writes so it
  // cannot clobber the active batch's render, while an initial-load batch
  // can still toast from its own token (see refreshDashboardData).
  let loadGeneration = 0;
  // Generation of the newest full (refreshDashboardData) batch that has
  // actually rendered. Charts batches never fetch assignments/events, so a
  // full batch superseded only by charts batches may still render those two
  // stats (see refreshDashboardData) unless a newer full batch rendered.
  let lastRenderedFullGeneration = 0;
  function newLoadBatch() {
    loadGeneration += 1;
    return { generation: loadGeneration, failed: false };
  }
  function isCurrentLoadBatch(batch) {
    return Boolean(batch) && batch.generation === loadGeneration;
  }
  function noteLoadFailure(batch) {
    if (batch) batch.failed = true;
  }

  // Scope session-cache keys to this user: sessionStorage survives in-tab
  // navigation, so an unscoped key could serve the previous account's data.
  function scopedCacheKey(key) {
    return `dashboard_${user && user.id ? user.id : 'anon'}_${key}`;
  }

  const dataCache = {
    get(key) {
      try {
        const cached = sessionStorage.getItem(scopedCacheKey(key));
        if (cached) {
          const { data, timestamp } = JSON.parse(cached);
          if (Date.now() - timestamp < CACHE_TTL) {
            return data;
          }
          sessionStorage.removeItem(scopedCacheKey(key));
        }
      } catch (_) {}
      return null;
    },
    set(key, data) {
      try {
        sessionStorage.setItem(scopedCacheKey(key), JSON.stringify({
          data,
          timestamp: Date.now()
        }));
      } catch (_) {}
    },
    clear(key) {
      try {
        sessionStorage.removeItem(scopedCacheKey(key));
      } catch (_) {}
    }
  };

  // In-flight dedupe for dashboard GETs (local fetch layer only; main.js
  // APP.API is unchanged). Overlapping refresh paths -- the 120s
  // auto-refresh firing while a charts refresh is still in flight, a
  // visibilitychange catch-up racing the interval, a deadline RETRY click
  // during its own request, or a second init -- used to issue a second
  // identical request for every URL already pending. Identical URLs now
  // share the one pending promise; the entry is dropped on settle, so
  // sequential (non-overlapping) calls always fetch fresh exactly as
  // before, and the session dataCache above still governs completed data.
  const inFlightGets = new Map();
  function dedupeGet(url) {
    const existing = inFlightGets.get(url);
    if (existing) return existing;
    let promise;
    try {
      promise = Promise.resolve(APP.API.get(url));
    } catch (err) {
      promise = Promise.reject(err);
    }
    inFlightGets.set(url, promise);
    const cleanup = () => {
      if (inFlightGets.get(url) === promise) inFlightGets.delete(url);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  document.addEventListener('DOMContentLoaded', init);

  async function init() {
    // Welcome name - immediate
    const w = document.getElementById('studentWelcomeName');
    if (w) w.textContent = user.name || 'Student';

    // Show loading states immediately
    showLoadingStates();

    // Pending assignments stat box navigates to the assignments page
    const pendingBox = document.getElementById('pendingAssignments')?.closest('.stat-box');
    if (pendingBox) {
      pendingBox.style.cursor = 'pointer';
      // The clickable stat-box is a div: make it keyboard-operable too.
      pendingBox.setAttribute('tabindex', '0');
      pendingBox.setAttribute('role', 'button');
      pendingBox.setAttribute('aria-label', 'View pending assignments');
      pendingBox.addEventListener('click', () => {
        APP.navigateToDashboard('/dashboard/student-assignments.html');
      });
      pendingBox.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          APP.navigateToDashboard('/dashboard/student-assignments.html');
        }
      });
    }

    // Render static content immediately
    renderTodaySchedule();
    renderRecentActivity();
    renderSoaPortalBanner();
    initExamPlanner();

    // Fetch all data in parallel for faster loading
    await Promise.all([
      refreshDashboardData(),
      loadNextDeadline(),
      loadBunkBudgetCell()
    ]);

    // Start auto-refresh for charts
    startAutoRefresh();

    // Clean up on page unload
    window.addEventListener('beforeunload', stopAutoRefresh);
    
    // Handle visibility change to pause/resume refresh
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  /**
   * Start auto-refresh timer for charts
   */
  function startAutoRefresh() {
    stopAutoRefresh(); // Clear any existing timer
    autoRefreshTimer = setInterval(async () => {
      // Only refresh if page is visible
      if (!document.hidden) {
        await refreshChartsData();
      }
    }, AUTO_REFRESH_INTERVAL);
  }

  /**
   * Stop auto-refresh timer
   */
  function stopAutoRefresh() {
    if (autoRefreshTimer) {
      clearInterval(autoRefreshTimer);
      autoRefreshTimer = null;
    }
  }

  /**
   * Handle page visibility change
   */
  function handleVisibilityChange() {
    if (document.hidden) {
      // Pause refresh when page is hidden
      stopAutoRefresh();
    } else {
      // Resume refresh when page is visible. If the page was hidden longer
      // than one interval, refresh now instead of serving stale charts
      // for up to another 120s.
      startAutoRefresh();
      if (Date.now() - lastChartsRefreshAt >= AUTO_REFRESH_INTERVAL) {
        refreshChartsData();
      }
    }
  }

  /**
   * Refresh all dashboard data
   */
  async function refreshDashboardData() {
    const batch = newLoadBatch();
    const [attendance, marks, assignments, events] = await Promise.all([
      getAttendance(false, batch),
      getMarks(false, batch),
      getAssignments(batch),
      getEvents(batch)
    ]);

    // Only the newest batch renders: a stale completion must not overwrite
    // the active batch's stats/charts (or its CTA gating) with older data.
    // The toast below deliberately stays outside this guard -- it reads this
    // batch's own failure token, so a superseded initial load still reports
    // its failure exactly once instead of losing the toast to the overlap.
    if (isCurrentLoadBatch(batch)) {
      lastRenderedFullGeneration = batch.generation;
      setStat('overallAttendance', attendance.percent != null ? attendance.percent + '%' : '--', { soaStat: true, loadFailed: batch.failed });
      setStat('currentCGPA', marks.gpa != null ? String(marks.gpa) : '--', { soaStat: true, loadFailed: batch.failed });
      setStat('pendingAssignments', assignments.pendingCount != null ? String(assignments.pendingCount) : '--');
      setStat('upcomingEvents', events.count != null ? String(events.count) : '--');

      updateStripAttendance(attendance);

      if (attendance.total > 0) {
        clearChartEmpty('attendanceChart');
        renderAttendanceChart(attendance.present, attendance.absent);
      } else {
        markChartEmpty('attendanceChart', batch.failed);
      }

      if (Array.isArray(marks.summary) && marks.summary.length) {
        clearChartEmpty('performanceChart');
        renderPerformanceChart(marks.summary);
      } else {
        markChartEmpty('performanceChart', batch.failed);
      }
    } else if (batch.generation > lastRenderedFullGeneration) {
      // Superseded only by charts batch(es), which never fetch
      // assignments/events: render those two stats from this batch so they
      // do not stay stuck on the loading skeleton. (If a newer full batch
      // had already rendered, its generation would exceed this batch's and
      // this branch is skipped.) Failure gating does not apply here: these
      // stats never carried the SOA connect CTA.
      setStat('pendingAssignments', assignments.pendingCount != null ? String(assignments.pendingCount) : '--');
      setStat('upcomingEvents', events.count != null ? String(events.count) : '--');
    }

    if (batch.failed && typeof showToast === 'function') showToast('Some dashboard data could not be loaded. Check your connection and refresh.', 'error');
  }

  /**
   * Refresh only charts data (for auto-refresh)
   */
  async function refreshChartsData() {
    // Clear cache to get fresh data
    dataCache.clear('attendance');
    dataCache.clear('marks');

    // This batch's own failure token only (no toast on auto-refresh), so it
    // can neither reset nor inherit another batch's failure state.
    const batch = newLoadBatch();
    const [attendance, marks] = await Promise.all([
      getAttendance(true, batch), // Force fresh data
      getMarks(true, batch)
    ]);
    lastChartsRefreshAt = Date.now();

    if (!isCurrentLoadBatch(batch)) return;
    setStat('overallAttendance', attendance.percent != null ? attendance.percent + '%' : '--', { soaStat: true, loadFailed: batch.failed });
    setStat('currentCGPA', marks.gpa != null ? String(marks.gpa) : '--', { soaStat: true, loadFailed: batch.failed });
    updateStripAttendance(attendance);

    if (attendance.total > 0) {
      updateAttendanceChart(attendance.present, attendance.absent);
    }
    if (Array.isArray(marks.summary) && marks.summary.length) {
      updatePerformanceChart(marks.summary);
    }
  }

  function showLoadingStates() {
    // Show skeleton loading for stats
    const statElements = ['overallAttendance', 'currentCGPA', 'pendingAssignments', 'upcomingEvents'];
    statElements.forEach(id => {
      const el = document.getElementById(id);
      if (el && el.textContent === '--') {
        el.classList.add('loading-skeleton');
      }
    });
  }

  function setText(id, txt) {
    const el = document.getElementById(id);
    if (el) {
      el.textContent = txt;
      el.classList.remove('loading-skeleton');
    }
  }

  function setStat(id, txt, options = {}) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = txt;
    el.classList.remove('loading-skeleton');
    const box = el.closest('.stat-box');
    if (!box) return;
    let link = box.querySelector('.stat-connect-link');
    if (txt === '--' && options.soaStat && !options.loadFailed) {
      el.classList.add('stat-muted');
      if (!link) {
        link = document.createElement('a');
        link.className = 'stat-connect-link';
        link.href = '/connect-portal.html';
        link.textContent = 'Connect SOA portal \u2192';
        box.appendChild(link);
      }
    } else {
      el.classList.toggle('stat-muted', txt === '--');
      if (link) link.remove();
    }
  }

  function offlineCacheReady() {
    try {
      return Boolean(window.APP && window.APP.OfflineCache && window.APP.OfflineCache.available && window.APP.OfflineCache.available());
    } catch (_) {
      return false;
    }
  }

  async function offlineCachePut(key, value) {
    if (!offlineCacheReady()) return;
    try {
      await window.APP.OfflineCache.put(key, value);
      await window.APP.OfflineCache.setStamp(key, new Date().toISOString());
    } catch (_) { }
  }

  async function offlineCacheGet(key) {
    if (!offlineCacheReady()) return null;
    try {
      return await window.APP.OfflineCache.get(key);
    } catch (_) {
      return null;
    }
  }

  async function offlineCacheStamp(key) {
    if (!offlineCacheReady()) return null;
    try {
      return await window.APP.OfflineCache.getStamp(key);
    } catch (_) {
      return null;
    }
  }

  async function showCachedBadge() {
    const hero = document.querySelector('.page-hero .hero-content-inline > div');
    // Set the flag before awaiting: concurrent callers (attendance + marks
    // + timetable fallbacks) could otherwise all pass the DOM check and
    // append duplicate badges with the same id.
    if (!hero || cacheBadgeShown || document.getElementById('dashboardCacheBadge')) return;
    cacheBadgeShown = true;
    const stamp = await offlineCacheStamp('attendance');
    if (document.getElementById('dashboardCacheBadge')) return;
    const badge = document.createElement('div');
    badge.id = 'dashboardCacheBadge';
    badge.className = 'cache-badge';
    badge.textContent = formatStampLabel(stamp);
    hero.appendChild(badge);
  }

  function formatStampLabel(stamp) {
    const date = typeof stamp === 'string' && stamp ? new Date(stamp) : null;
    if (!date || Number.isNaN(date.getTime())) return 'CACHED';
    const pad = (value) => String(value).padStart(2, '0');
    return `CACHED \u00b7 SYNCED ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function istFormatter(options) {
    return new Intl.DateTimeFormat('en-US', Object.assign({ timeZone: 'Asia/Kolkata' }, options));
  }

  function istDayName() {
    const fallback = DAY_NAMES[new Date().getDay()];
    try {
      const part = istFormatter({ weekday: 'long' }).formatToParts(new Date()).find((item) => item.type === 'weekday');
      return part && DAY_NAMES.includes(part.value) ? part.value : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function istMinutesOfDay() {
    try {
      const parts = istFormatter({ hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(new Date());
      const hourPart = parts.find((item) => item.type === 'hour');
      const minutePart = parts.find((item) => item.type === 'minute');
      const hour = Number(hourPart && hourPart.value);
      const minute = Number(minutePart && minutePart.value);
      if (Number.isFinite(hour) && Number.isFinite(minute)) {
        return (hour % 24) * 60 + minute;
      }
    } catch (_) { }
    const now = new Date();
    return now.getHours() * 60 + now.getMinutes();
  }

  function markChartEmpty(canvasId, loadFailed = false) {
    const canvas = document.getElementById(canvasId);
    if (!canvas || !canvas.parentElement) return;
    const wrapper = canvas.parentElement;
    canvas.style.display = 'none';
    if (wrapper.querySelector('.chart-empty')) return;
    const empty = document.createElement('div');
    empty.className = 'chart-empty';
    empty.innerHTML = loadFailed
      ? '<div class="chart-empty-label">Data could not be loaded</div>'
      : '<div class="chart-empty-label">No data yet</div><a class="stat-connect-link" href="/connect-portal.html">Connect SOA portal \u2192</a>';
    wrapper.appendChild(empty);
  }

  function clearChartEmpty(canvasId) {
    const canvas = document.getElementById(canvasId);
    if (!canvas || !canvas.parentElement) return;
    const wrapper = canvas.parentElement;
    const empty = wrapper.querySelector('.chart-empty');
    if (empty) empty.remove();
    canvas.style.display = '';
  }

  function formatDateTime(value) {
    if (!value) return 'recently';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString('en-IN', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit'
    });
  }

  async function getAttendance(forceFresh = false, batch = null) {
    // Check cache first (unless forcing fresh)
    if (!forceFresh) {
      const cached = dataCache.get('attendance');
      if (cached) return cached;
    }

    try {
      const r = await dedupeGet(`/attendance/student/${encodeURIComponent(user.id)}`);
      const result = normalizeAttendance(r.data);
      dataCache.set('attendance', result);
      await offlineCachePut('attendance', r.data);
      return result;
    } catch (_) {
      const cachedSnapshot = await offlineCacheGet('attendance');
      if (cachedSnapshot && Array.isArray(cachedSnapshot.summary) && cachedSnapshot.summary.length) {
        const result = normalizeAttendance(cachedSnapshot);
        await showCachedBadge();
        return result;
      }
      noteLoadFailure(batch);
      return { present: 0, absent: 0, total: 0, percent: null, summary: [] };
    }
  }

  function normalizeAttendance(data) {
    const summary = data?.summary || [];
    let present = 0, total = 0;
    summary.forEach(s => {
      present += Number(s.present_count || 0);
      total += Number(s.total_classes || 0);
    });
    const absent = Math.max(0, total - present);
    const percent = total ? Math.round((present / total) * 100) : null;
    return { present, total, absent, percent, summary };
  }

  async function getMarks(forceFresh = false, batch = null) {
    // Check cache first (unless forcing fresh)
    if (!forceFresh) {
      const cached = dataCache.get('marks');
      if (cached) return cached;
    }

    try {
      const r = await dedupeGet(`/marks/student/${encodeURIComponent(user.id)}`);
      const result = normalizeMarks(r.data);
      dataCache.set('marks', result);
      await offlineCachePut('marks', r.data);
      return result;
    } catch (_) {
      const cachedSnapshot = await offlineCacheGet('marks');
      if (cachedSnapshot && ((Array.isArray(cachedSnapshot.summary) && cachedSnapshot.summary.length) || cachedSnapshot.cgpa != null)) {
        const result = normalizeMarks(cachedSnapshot);
        await showCachedBadge();
        return result;
      }
      noteLoadFailure(batch);
      return { gpa: null, summary: [] };
    }
  }

  function normalizeMarks(data) {
    const summary = data?.summary || [];
    if (!summary.length) {
      return { gpa: data?.cgpa != null ? Number(data.cgpa) : null, summary };
    }
    let totalPct = 0;
    summary.forEach(s => {
      totalPct += (Number(s.avg_marks || 0) / Number(s.avg_total || 100)) * 100;
    });
    const avgPct = totalPct / summary.length;
    const gpa = data?.cgpa != null ? Number(data.cgpa) : Number((avgPct / 10).toFixed(2));
    return { gpa, summary };
  }

  async function getAssignments(batch = null) {
    // Check cache first
    const cached = dataCache.get('assignments');
    if (cached) return cached;

    try {
      const r = await dedupeGet('/assignments/student');
      const result = normalizeAssignments(r.data);
      dataCache.set('assignments', result);
      return result;
    } catch (_) {
      noteLoadFailure(batch);
      return { pendingCount: null };
    }
  }

  function normalizeAssignments(list) {
    const arr = Array.isArray(list) ? list : (list?.data || []);
    if (!arr.length) return { pendingCount: 0 };
    // /api/assignments/student returns submission_status null for unsubmitted work
    // ('submitted' / 'graded' otherwise), never the words "pending" or "not submitted".
    const pendingCount = arr.filter(a => !a.submission_status).length;
    return { pendingCount };
  }

  async function getEvents(batch = null) {
    // Check cache first
    const cached = dataCache.get('events');
    if (cached) return cached;

    try {
      const r = await dedupeGet('/events');
      const result = { count: Array.isArray(r.data) ? countUpcomingEvents(r.data) : null };
      dataCache.set('events', result);
      return result;
    } catch (_) {
      noteLoadFailure(batch);
      return { count: null };
    }
  }

  // GET /events returns every active event (past ones included, newest
  // first), but the stat reads "Events / Coming up soon" — count only
  // events dated today or later, at day granularity (event_date may be
  // date-only). Undated/unparseable events cannot be claimed upcoming.
  function countUpcomingEvents(events) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return events.filter((ev) => {
      const raw = ev?.event_date || ev?.date;
      if (!raw) return false;
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) return false;
      d.setHours(0, 0, 0, 0);
      return d >= today;
    }).length;
  }

  // Store chart instances to destroy before re-creating
  let attendanceChartInstance = null;
  let performanceChartInstance = null;
  // Last rendered inputs, re-rendered on app:themechange so legend/tick/grid
  // colours baked at creation (chartTextColor/chartGridColor) follow the theme.
  let lastAttendance = null;
  let lastPerformance = null;

  function isLightTheme() {
    return document.body.classList.contains('light-theme');
  }

  function chartTextColor() {
    return isLightTheme() ? '#1d1d20' : '#f6f3ee';
  }

  function chartGridColor() {
    return isLightTheme() ? 'rgba(29, 29, 32, 0.1)' : 'rgba(255,255,255,0.1)';
  }

  function renderAttendanceChart(present, absent) {
    const el = document.getElementById('attendanceChart');
    if (!el) return;
    if (typeof Chart === 'undefined') { markChartEmpty('attendanceChart', true); return; }
    lastAttendance = { present, absent };
    clearChartEmpty('attendanceChart');
    
    // Destroy existing chart if it exists
    if (attendanceChartInstance) {
      attendanceChartInstance.destroy();
      attendanceChartInstance = null;
    }
    
    // Also check for Chart.js internal reference
    try {
      const existingChart = typeof Chart.getChart === 'function' ? Chart.getChart(el) : null;
      if (existingChart) existingChart.destroy();
    } catch (_) {}
    
    try {
      attendanceChartInstance = new Chart(el, {
        type: 'doughnut',
        data: {
          labels: ['Present', 'Absent'],
          datasets: [{
            data: [present, absent],
            backgroundColor: [isLightTheme() ? '#1f6f58' : '#6fd3ae', '#d9584a'],
            borderColor: isLightTheme() ? '#ede9e6' : '#1b1716',
            borderWidth: 3,
            hoverOffset: 4
          }]
        },
        options: {
          cutout: '74%',
          plugins: {
            legend: {
              display: true,
              position: 'bottom',
              labels: { color: chartTextColor(), usePointStyle: true, pointStyleWidth: 8, padding: 16, font: { family: 'Spline Sans Mono, monospace', size: 11 } }
            }
          },
          animation: {
            duration: 300 // Faster animation for smooth updates
          }
        }
      });
    } catch (err) {
      console.error('Chart error:', err);
    }
  }

  /**
   * Update attendance chart data without destroying it
   */
  function updateAttendanceChart(present, absent) {
    lastAttendance = { present, absent };
    if (attendanceChartInstance) {
      // Use proper Chart.js data update - splice and push for proper reactivity
      attendanceChartInstance.data.datasets[0].data.splice(0, attendanceChartInstance.data.datasets[0].data.length);
      attendanceChartInstance.data.datasets[0].data.push(present, absent);
      attendanceChartInstance.update('none'); // Update without animation for smooth refresh
    } else {
      renderAttendanceChart(present, absent);
    }
  }

  function renderPerformanceChart(summary) {
    const el = document.getElementById('performanceChart');
    if (!el) return;
    if (typeof Chart === 'undefined') { markChartEmpty('performanceChart', true); return; }
    clearChartEmpty('performanceChart');

    // Destroy existing chart if it exists
    if (performanceChartInstance) {
      performanceChartInstance.destroy();
      performanceChartInstance = null;
    }
    
    // Also check for Chart.js internal reference
    try {
      const existingChart = typeof Chart.getChart === 'function' ? Chart.getChart(el) : null;
      if (existingChart) existingChart.destroy();
    } catch (_) {}

    if (!summary || !summary.length) {
      return;
    }
    lastPerformance = summary;

    const labels = summary.map(s => s.subject || 'Unknown');
    const data = summary.map(s => {
      const marks = Number(s.avg_marks || 0);
      const total = Number(s.avg_total || 100);
      return Number(((marks / total) * 100).toFixed(1));
    });

    try {
      performanceChartInstance = new Chart(el, {
        type: 'bar',
        data: {
          labels,
          datasets: [{
            label: 'Percentage',
            data,
            backgroundColor: '#2f8a6f',
            hoverBackgroundColor: isLightTheme() ? '#1f6f58' : '#6fd3ae',
            borderRadius: 3,
            maxBarThickness: 44
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: true,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                label: (ctx) => `${ctx.parsed.y}%`
              }
            }
          },
          scales: {
            y: {
              beginAtZero: true,
              max: 100,
              ticks: { color: chartTextColor(), callback: (v) => `${v}%`, font: { family: 'Spline Sans Mono, monospace', size: 11 } },
              grid: { color: chartGridColor() },
              border: { display: false }
            },
            x: {
              ticks: { color: chartTextColor(), maxRotation: 24, autoSkip: false, font: { family: 'Instrument Sans, sans-serif', size: 11 } },
              grid: { display: false },
              border: { color: chartGridColor() }
            }
          },
          animation: {
            duration: 300 // Faster animation for smooth updates
          }
        }
      });
    } catch (err) {
      console.error('Chart error:', err);
    }
  }

  // main.js dispatches this on window after toggling body.light-theme;
  // render*Chart destroy/recreate, so re-calling them rebakes text/grid colours.
  // Coalesce bursts into one destroy/recreate pair: chart colours are read
  // live from body.light-theme at render time, so a render 50ms after the
  // first event of a burst still reflects the final theme.
  let themeRenderTimer = null;
  window.addEventListener('app:themechange', () => {
    if (themeRenderTimer) return;
    themeRenderTimer = setTimeout(() => {
      themeRenderTimer = null;
      if (lastAttendance) renderAttendanceChart(lastAttendance.present, lastAttendance.absent);
      if (lastPerformance) renderPerformanceChart(lastPerformance);
    }, 50);
  });

  /**
   * Update performance chart data without destroying it
   */
  function updatePerformanceChart(summary) {
    if (!summary || !summary.length) {
      return;
    }
    lastPerformance = summary;

    const data = summary.map(s => {
      const marks = Number(s.avg_marks || 0);
      const total = Number(s.avg_total || 100);
      return Number(((marks / total) * 100).toFixed(1));
    });

    if (performanceChartInstance) {
      // Use proper Chart.js data update - splice and push for proper reactivity.
      // Labels must be synced too: subjects can change between refreshes,
      // and updating only the data would keep the old subject names.
      performanceChartInstance.data.datasets[0].data.splice(0, performanceChartInstance.data.datasets[0].data.length);
      data.forEach(val => performanceChartInstance.data.datasets[0].data.push(val));
      const labels = summary.map(s => s.subject || 'Unknown');
      performanceChartInstance.data.labels.splice(0, performanceChartInstance.data.labels.length, ...labels);
      performanceChartInstance.update('none'); // Update without animation for smooth refresh
    } else {
      renderPerformanceChart(summary);
    }
  }

  async function renderTodaySchedule() {
    const container = document.getElementById('todaySchedule');
    if (!container) return;

    let serverData = null;
    let timetableFetchFailed = false;
    try {
      const r = await dedupeGet('/soa/me');
      serverData = r?.data || null;
    } catch (_) { timetableFetchFailed = true; }

    if (!serverData) {
      const cachedSnapshot = await offlineCacheGet('timetable');
      if (cachedSnapshot && buildTimetableModel(cachedSnapshot)) {
        serverData = cachedSnapshot;
        await showCachedBadge();
      }
    }

    if (serverData) {
      await offlineCachePut('timetable', serverData);
    }

    const model = serverData ? buildTimetableModel(serverData) : null;
    if (!model) {
      updateStripNextClass(null);
      // A failed fetch is not the same as "no timetable imported": show a
      // load-error state instead of telling the user to import (again).
      container.innerHTML = timetableFetchFailed ? `
        <div class="schedule-item">
          <div>
            <strong>Timetable unavailable</strong>
            <p style="color: var(--text-secondary); font-size: 0.9rem; margin: 0.25rem 0 0 0;">We couldn't load your timetable right now. Check your connection and refresh the page.</p>
          </div>
          <div style="color: var(--text-secondary);">—</div>
        </div>
      ` : `
        <div class="schedule-item">
          <div>
            <strong>No timetable yet</strong>
            <p style="color: var(--text-secondary); font-size: 0.9rem; margin: 0.25rem 0 0.6rem 0;">Import your timetable to see today</p>
            <a class="stat-connect-link" href="/connect-portal.html">Connect SOA portal \u2192</a>
          </div>
          <div style="color: var(--text-secondary);">—</div>
        </div>
      `;
      return;
    }

    const day = istDayName();
    const entries = extractTodayEntries(model, day);
    const nowMinutes = istMinutesOfDay();
    const activeEntry = entries.find((entry) => entry.startTime != null && entry.endTime != null && nowMinutes >= entry.startTime && nowMinutes < entry.endTime);
    const nextEntry = activeEntry ? null : entries.find((entry) => entry.startTime != null && entry.startTime > nowMinutes);
    updateStripNextClass(activeEntry ? Object.assign({}, activeEntry, { isNow: true }) : nextEntry);
    renderDashboardInsightsLine(model, entries);

    if (!entries.length) {
      container.innerHTML = `
        <div class="schedule-item">
          <div>
            <strong>No classes today</strong>
            <p style="color: var(--text-secondary); font-size: 0.9rem; margin: 0.5rem 0 0 0;">Enjoy your day off!</p>
          </div>
          <div style="color: var(--text-secondary);">—</div>
        </div>
      `;
      return;
    }

    container.innerHTML = entries.map((entry) => renderScheduleItem(entry, nowMinutes)).join('');
  }

  function renderScheduleItem(entry, nowMinutes) {
    const isNow = entry.startTime != null && entry.endTime != null && nowMinutes >= entry.startTime && nowMinutes < entry.endTime;
    return `
      <div class="schedule-item"${isNow ? ' style="border-left: 2px solid var(--primary);"' : ''}>
        <div>
          <strong>${isNow ? '<span style="color:var(--color-accent-text);">NOW</span> \u00b7 ' : ''}${APP.sanitize(entry.subject || 'Saved class')}</strong>
          <p style="color: var(--text-secondary); font-size: 0.85rem; margin: 0.25rem 0 0 0;">
            ${APP.sanitize(entry.details || entry.rawText)}
          </p>
        </div>
        <div style="color:var(--color-accent-text); font-weight: 600;">${APP.sanitize(entry.timeLabel || '')}</div>
      </div>
    `;
  }

  // Day-attached entries for window.TimetableInsights (loaded by the page;
  // see timetable-insights.js). Mirrors buildInsightEntries() in
  // student-timetable.js: parseTimetableCell carries no day, so the day is
  // taken from the header/row label, and slot labels become time hints so
  // untimed cells still get startTime/endTime minutes.
  function buildDashboardInsightEntries(model) {
    const entries = [];
    const push = (entry, day) => {
      if (entry) entries.push(Object.assign({}, entry, { day }));
    };
    const dayHeaderIndexes = model.headers
      .map((header, index) => ({ header, index }))
      .filter(({ header, index }) => canonicalDayName(header) !== null
        && findDayIndex(model.headers, header) === index);
    if (dayHeaderIndexes.length) {
      const hasLabelColumn = canonicalDayName(model.headers[0]) === null;
      dayHeaderIndexes.forEach(({ header, index }) => {
        model.rows.forEach((row) => {
          push(parseTimetableCell(row[index], hasLabelColumn ? timeRangeHint(row[0]) : undefined), header);
        });
      });
      return entries;
    }
    model.rows.forEach((row) => {
      const day = canonicalDayName(row[0]);
      if (!day) return;
      row.slice(1).forEach((cell, index) => {
        push(parseTimetableCell(cell, timeRangeHint(model.headers[index + 1])), day);
      });
    });
    return entries;
  }

  function formatMinutesClock(minutes) {
    const safe = Math.max(0, Math.min(1440, Math.floor(minutes) || 0));
    return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
  }

  // Additive only: guarded, textContent-rendered, hidden unless insights
  // loaded and today's entries carry times. `now` uses the IST helpers,
  // not the local clock TimetableInsights would use for a Date argument.
  function renderDashboardInsightsLine(model, todayEntries) {
    try {
      const line = document.getElementById('dashboardInsightsLine');
      if (!line) return;
      line.hidden = true;
      line.textContent = '';
      const insights = typeof window !== 'undefined' ? window.TimetableInsights : null;
      if (!insights || typeof insights.nextClass !== 'function') return;
      if (!Array.isArray(todayEntries)
        || !todayEntries.some((entry) => entry && entry.startTime != null && entry.endTime != null)) return;
      const entries = buildDashboardInsightEntries(model);
      if (!entries.length) return;
      const next = insights.nextClass(entries, { day: istDayName(), minutes: istMinutesOfDay() });
      if (!next) return;
      const start = next.start != null ? next.start : next.startTime;
      if (start == null) return;
      const when = next.daysAhead === 0 ? 'today'
        : next.daysAhead === 1 ? 'tomorrow'
          : `${next.day}, in ${next.daysAhead} days`;
      line.textContent = `Next class: ${next.subject || 'Unnamed class'} at ${formatMinutesClock(start)} (${when})`;
      line.hidden = false;
    } catch (_) {
      // Insights must never break the schedule itself.
    }
  }

  function buildTimetableModel(data) {
    const rawSection = data?.raw?.sections?.timetable || null;
    const rawTable = Array.isArray(rawSection?.tables)
      ? rawSection.tables.find((table) => Array.isArray(table.rows) && table.rows.length)
      : null;

    if (rawTable) {
      const headers = Array.isArray(rawTable.headers) && rawTable.headers.length
        ? rawTable.headers.map((header) => String(header || '').trim())
        : Array.from({ length: Math.max(...rawTable.rows.map((row) => Array.isArray(row) ? row.length : 0), 0) }, (_, index) => `Column ${index + 1}`);
      const rows = rawTable.rows
        .filter((row) => Array.isArray(row) && row.some((cell) => hasText(cell)))
        .map((row) => headers.map((_, index) => String(row[index] || '').trim()));

      if (rows.length) {
        return { headers, rows };
      }
    }

    const timetable = Array.isArray(data?.timetable) ? data.timetable : [];
    if (!timetable.length) {
      return null;
    }

    if (Array.isArray(timetable[0])) {
      const width = Math.max(...timetable.map((row) => Array.isArray(row) ? row.length : 0), 0);
      return {
        headers: Array.from({ length: width }, (_, index) => `Column ${index + 1}`),
        rows: timetable.map((row) => Array.from({ length: width }, (_, index) => String((row || [])[index] || '').trim()))
      };
    }

    const headers = Array.from(timetable.reduce((set, row) => {
      Object.keys(row || {}).forEach((key) => set.add(key));
      return set;
    }, new Set()));

    if (!headers.length) {
      return null;
    }

    return {
      headers,
      rows: timetable.map((row) => headers.map((header) => String(row?.[header] || '').trim()))
    };
  }

  // Mirrors the fixed student-timetable.js counting/extraction semantics
  // (duplicated here for this page's data flow; keep the two in sync):
  // column-oriented models count only first-occurrence canonical day
  // columns, row-oriented models count only slice(1) cells of real day
  // rows, so day/time labels are never counted as classes. Dashboard
  // renders only today's entries below; the weekly count shares these
  // orientation rules and the same cell parser.
  function extractAllEntries(model) {
    const dayHeaderIndexes = model.headers
      .map((header, index) => ({ header, index }))
      .filter(({ header, index }) => canonicalDayName(header) !== null
        && findDayIndex(model.headers, header) === index);
    if (dayHeaderIndexes.length) {
      return dayHeaderIndexes.flatMap(({ index }) => model.rows
        .map((row) => parseTimetableCell(row[index]))
        .filter(Boolean));
    }

    const rowOriented = model.rows.filter((row) => canonicalDayName(row[0]) !== null);
    if (rowOriented.length) {
      return rowOriented
        .flatMap((row) => row.slice(1).map((cell) => parseTimetableCell(cell)))
        .filter(Boolean);
    }

    return model.rows
      .flatMap((row) => row.map((cell) => parseTimetableCell(cell)))
      .filter(Boolean);
  }

  function extractTodayEntries(model, today) {
    const headerDayIndex = findDayIndex(model.headers, today);
    if (headerDayIndex !== -1) {
      // Column-oriented rows carry the slot in column 0 (when that
      // column is not itself a day column); pass it as the time hint
      // so entries get times instead of timeless slots.
      const hasLabelColumn = canonicalDayName(model.headers[0]) === null;
      return model.rows
        .map((row) => parseTimetableCell(row[headerDayIndex], hasLabelColumn ? timeRangeHint(row[0]) : undefined))
        .filter(Boolean);
    }

    const canonicalToday = canonicalDayName(today) || today;
    const rowForToday = model.rows.find((row) => canonicalDayName(row[0]) === canonicalToday);
    if (!rowForToday) {
      return [];
    }

    return rowForToday
      .slice(1)
      .map((cell, index) => parseTimetableCell(cell, model.headers[index + 1]))
      .filter(Boolean);
  }

  function parseTimetableCell(text, labelHint) {
    const rawText = String(text || '').replace(/\s+/g, ' ').trim();
    if (!hasText(rawText) || /^(-|break|lunch|free)$/i.test(rawText)) {
      return null;
    }

    const timeRangePattern = /(\d{1,2}:\d{2}\s*(?:AM|PM)?)\s*(?:to|-)\s*(\d{1,2}:\d{2}\s*(?:AM|PM)?)/i;
    const timeMatch = rawText.match(timeRangePattern)
      || (labelHint ? String(labelHint).match(timeRangePattern) : null);
    const subjectCodeMatch = rawText.match(/\b[A-Z]{2,}\d{3,}[A-Z]?\b/);
    const roomMatch = rawText.match(/\b[A-Z]-\d+(?:\/[A-Z ]+)?\b|\bCLASS ROOM\b|\bLAB\b/i);
    const timeLabel = timeMatch ? `${timeMatch[1]} - ${timeMatch[2]}` : (labelHint || null);
    const startTime = timeMatch ? parseTodayTime(timeMatch[1]) : null;
    const endTime = timeMatch ? parseTodayTime(timeMatch[2]) : null;
    const withoutTime = timeMatch ? rawText.replace(timeMatch[0], '').trim() : rawText;
    const subject = subjectCodeMatch ? subjectCodeMatch[0] : withoutTime.slice(0, 80);
    // A cell holding only a time range (e.g. a slot label swept up by a
    // column count) has no class in it; don't count/show it as one.
    if (!subject) {
      return null;
    }

    return {
      rawText,
      timeLabel,
      startTime,
      endTime,
      endLabel: timeMatch ? timeMatch[2].trim() : null,
      subject,
      subjectCode: subjectCodeMatch ? subjectCodeMatch[0] : null,
      details: roomMatch ? `${withoutTime} | ${roomMatch[0]}` : withoutTime
    };
  }

  function parseTodayTime(value) {
    const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
    if (!match) return null;

    let hours = Number(match[1]);
    const minutes = Number(match[2]);
    const meridian = (match[3] || '').toUpperCase();

    if (minutes > 59) return null;
    if (meridian) {
      if (hours < 1 || hours > 12) return null;
    } else if (hours > 23 && !(hours === 24 && minutes === 0)) {
      return null;
    }

    if (meridian === 'PM' && hours < 12) {
      hours += 12;
    } else if (meridian === 'AM' && hours === 12) {
      hours = 0;
    }

    return hours * 60 + minutes;
  }

  // Full day name for a label ('Monday', 'Mon.', '"monday"'), or null.
  // Mirrors the abbreviation handling in student-timetable.js /
  // timetable-insights.js; portal headers/first columns are not always
  // spelled out in full.
  const DAY_ABBREVIATIONS = {
    sun: 'Sunday', mon: 'Monday', tue: 'Tuesday', tues: 'Tuesday',
    wed: 'Wednesday', thu: 'Thursday', thur: 'Thursday', thurs: 'Thursday',
    fri: 'Friday', sat: 'Saturday'
  };

  function canonicalDayName(value) {
    const key = normalizeLabel(value);
    if (!key) return null;
    const full = DAY_NAMES.find((day) => normalizeLabel(day) === key);
    if (full) return full;
    return DAY_ABBREVIATIONS[key] || null;
  }

  function findDayIndex(headers, dayName) {
    const targetDay = canonicalDayName(dayName);
    return headers.findIndex((header) => (targetDay
      ? canonicalDayName(header) === targetDay
      : normalizeLabel(header) === normalizeLabel(dayName)));
  }

  function timeRangeHint(value) {
    const text = String(value || '').trim();
    return /\d{1,2}:\d{2}/.test(text) ? text : undefined;
  }

  function normalizeLabel(value) {
    return String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '');
  }

  function hasText(value) {
    return Boolean(String(value || '').trim());
  }

  function updateStripNextClass(entry) {
    const labelEl = document.getElementById('stripNextClass');
    if (entry && entry.isNow) {
      setText('stripNextClass', entry.subject ? `NOW: ${entry.subject}` : 'NOW');
      const timeEl = document.getElementById('stripNextClassTime');
      if (timeEl) {
        timeEl.textContent = entry.endLabel ? `until ${entry.endLabel}` : (entry.timeLabel || '');
      }
      if (labelEl) {
        labelEl.style.color = 'var(--primary)';
      }
      return;
    }
    setText('stripNextClass', entry?.subject || 'No class');
    const timeEl = document.getElementById('stripNextClassTime');
    if (timeEl) {
      timeEl.textContent = entry?.timeLabel || '';
    }
    if (labelEl) {
      labelEl.style.color = '';
    }
  }

  function updateStripAttendance(attendance) {
    setText('stripAttendance', attendance.percent != null ? attendance.percent + '%' : '--');
    const subEl = document.getElementById('stripAttendanceSub');
    if (subEl) {
      subEl.textContent = attendance.total > 0
        ? `${attendance.present}/${attendance.total} classes`
        : '';
    }
  }

  async function loadBunkBudgetCell() {
    const strip = document.getElementById('todayStrip');
    if (!strip || document.getElementById('stripBunkBudget')) return;
    const cell = document.createElement('div');
    cell.className = 'today-cell';
    cell.innerHTML = '<span class="today-label">Bunk budget</span><span class="today-value" id="stripBunkBudget">—</span><span class="today-sub" id="stripBunkBudgetSub"></span>';
    strip.appendChild(cell);
    let canMissValues = [];
    try {
      const r = await dedupeGet('/attendance/bunk-plan?threshold=75');
      canMissValues = (Array.isArray(r?.subjects) ? r.subjects : [])
        .map((s) => Number(s.canMiss))
        .filter((v) => Number.isFinite(v));
    } catch (_) { canMissValues = []; }
    const el = document.getElementById('stripBunkBudget');
    if (el && canMissValues.length) {
      el.textContent = `${Math.min(...canMissValues)} classes`;
      const subEl = document.getElementById('stripBunkBudgetSub');
      if (subEl) subEl.textContent = 'at 75% target';
    } else if (el) {
      // Failure/empty must not leave a perpetual loading-looking '--'.
      el.classList.add('stat-muted');
      const subEl = document.getElementById('stripBunkBudgetSub');
      if (subEl) subEl.textContent = 'No bunk data yet';
    }
  }

  async function loadNextDeadline() {
    try {
      const r = await dedupeGet('/agenda');
      deadlineFailures = 0;
      clearDeadlineRetry();
      const items = Array.isArray(r?.items) ? r.items : [];
      const now = Date.now();
      // Agenda is dueAt-sorted and includes a 12h grace window of overdue
      // items; the strip and list only claim future deadlines.
      const futureItems = items.filter(item => item && item.dueAt && new Date(item.dueAt).getTime() > now);
      renderDeadlinesList(futureItems);
      const next = futureItems[0];
      if (!next) {
        setDeadlineState('None', false);
        return;
      }
      setDeadlineState(next.title || 'Untitled', false);
      const dueEl = document.getElementById('stripDeadlineDue');
      if (dueEl) {
        dueEl.textContent = formatDueIn(new Date(next.dueAt).getTime());
      }
    } catch (_) {
      deadlineFailures += 1;
      renderDeadlinesList([], true);
      const dueEl = document.getElementById('stripDeadlineDue');
      if (dueEl && !dueEl.textContent) {
        dueEl.textContent = '';
      }
      setDeadlineState(deadlineFailures >= 2 ? 'UNAVAILABLE' : '--', true);
      attachDeadlineRetry();
    }
  }

  // #deadlinesList previously kept its static "No upcoming deadlines"
  // empty state forever, contradicting the strip when /agenda had items.
  // Render from the same agenda response; all dynamic text is sanitized.
  function renderDeadlinesList(items, loadFailed = false) {
    const container = document.getElementById('deadlinesList');
    if (!container) return;
    if (loadFailed) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-label">Deadlines unavailable</div>
          <p class="empty-state-hint">We couldn't load your deadlines right now. Use Retry above or refresh the page.</p>
        </div>
      `;
      return;
    }
    if (!items.length) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-label">No upcoming deadlines</div>
          <p class="empty-state-hint">Assignments and events with due dates will show up here.</p>
        </div>
      `;
      return;
    }
    container.innerHTML = items.slice(0, 5).map((item) => {
      const due = new Date(item.dueAt);
      const dueLabel = Number.isNaN(due.getTime())
        ? ''
        : due.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
      const meta = `${APP.sanitize(item.type || 'Deadline')}${Number.isNaN(due.getTime()) ? '' : ` \u00b7 ${APP.sanitize(formatDueIn(due.getTime()))}`}${dueLabel ? ` \u00b7 ${APP.sanitize(dueLabel)}` : ''}`;
      return `
        <div class="schedule-item">
          <div>
            <strong>${APP.sanitize(item.title || 'Untitled')}</strong>
            <p style="color: var(--text-secondary); font-size: 0.85rem; margin: 0.25rem 0 0 0;">${meta}</p>
          </div>
          <div style="color: var(--text-secondary);">—</div>
        </div>
      `;
    }).join('');
  }

  function setDeadlineState(text, muted) {
    const el = document.getElementById('stripDeadline');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('stat-muted', Boolean(muted));
  }

  function attachDeadlineRetry() {
    const el = document.getElementById('stripDeadline');
    if (!el || deadlineRetryLink || !el.isConnected) return;
    const retry = document.createElement('a');
    retry.className = 'stat-connect-link';
    retry.href = '#';
    retry.style.marginLeft = '0.4rem';
    retry.textContent = 'RETRY';
    retry.addEventListener('click', (event) => {
      event.preventDefault();
      loadNextDeadline();
    });
    el.insertAdjacentElement('afterend', retry);
    deadlineRetryLink = retry;
  }

  function clearDeadlineRetry() {
    if (deadlineRetryLink) {
      deadlineRetryLink.remove();
      deadlineRetryLink = null;
    }
  }

  function formatDueIn(dueTime) {
    const diff = dueTime - Date.now();
    if (diff <= 0) return 'now';
    const minutes = Math.floor(diff / 60000);
    if (minutes < 60) return `due in ${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `due in ${hours}h`;
    const days = Math.floor(hours / 24);
    return `due in ${days}d`;
  }

  // Exam countdown (window.ExamPlanner): localStorage-only, no fetch.
  // Guarded throughout — absent util/markup hides the whole widget.
  // The chip line hides when no upcoming exam exists; the collapsed
  // editor stays reachable so a first exam can be added (no empty-state
  // copy is shown). All dynamic text is set via textContent.
  function examPlannerApi() {
    try {
      const api = typeof window !== 'undefined' ? window.ExamPlanner : null;
      return api && typeof api.loadExams === 'function' && typeof api.saveExams === 'function'
        && typeof api.nextExam === 'function' && typeof api.countdownLabel === 'function'
        && typeof api.normalizeExams === 'function' && typeof api.isValidDateString === 'function'
        ? api : null;
    } catch (_) { return null; }
  }

  function initExamPlanner() {
    try {
      const wrap = document.getElementById('examPlanner');
      const form = document.getElementById('examEditorForm');
      const list = document.getElementById('examEditorList');
      if (!wrap || !form || !list || !examPlannerApi()) {
        if (wrap) wrap.hidden = true;
        return;
      }
      wrap.hidden = false;
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        addExamFromEditor();
      });
      list.addEventListener('click', (event) => {
        const target = event.target;
        const button = target && typeof target.closest === 'function'
          ? target.closest('button[data-exam-subject]') : null;
        if (!button) return;
        removeExamFromEditor(button.dataset.examSubject, button.dataset.examDate);
      });
      renderExamPlanner();
    } catch (_) {
      const wrap = document.getElementById('examPlanner');
      if (wrap) wrap.hidden = true;
    }
  }

  function setExamEditorStatus(message) {
    const status = document.getElementById('examEditorStatus');
    if (status) status.textContent = message || '';
  }

  function loadSavedExams() {
    const api = examPlannerApi();
    if (!api) return [];
    try { return api.loadExams(); } catch (_) { return []; }
  }

  function renderExamPlanner() {
    try {
      const api = examPlannerApi();
      const line = document.getElementById('examCountdownLine');
      const chip = document.getElementById('examCountdownChip');
      const list = document.getElementById('examEditorList');
      if (!api || !line || !chip || !list) return;

      const exams = loadSavedExams();
      const next = api.nextExam(exams);
      const label = next ? api.countdownLabel(next) : null;
      if (label) {
        chip.textContent = label;
        line.hidden = false;
      } else {
        chip.textContent = '';
        line.hidden = true;
      }

      list.replaceChildren();
      const sorted = api.normalizeExams(exams).slice().sort((a, b) => (
        a.date < b.date ? -1 : a.date > b.date ? 1 : (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0)
      ));
      sorted.forEach((examEntry) => {
        const row = document.createElement('li');
        row.className = 'exam-editor-row';
        const labelEl = document.createElement('span');
        labelEl.className = 'exam-editor-row-label';
        labelEl.textContent = `${examEntry.subject} \u00b7 ${examEntry.date}`;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'exam-editor-remove';
        remove.textContent = 'Remove';
        remove.dataset.examSubject = examEntry.subject;
        remove.dataset.examDate = examEntry.date;
        remove.setAttribute('aria-label', `Remove ${examEntry.subject} exam on ${examEntry.date}`);
        row.appendChild(labelEl);
        row.appendChild(remove);
        list.appendChild(row);
      });
    } catch (_) {
      const line = document.getElementById('examCountdownLine');
      if (line) line.hidden = true;
    }
  }

  function addExamFromEditor() {
    const api = examPlannerApi();
    const subjectInput = document.getElementById('examSubjectInput');
    const dateInput = document.getElementById('examDateInput');
    if (!api || !subjectInput || !dateInput) return;
    const subject = String(subjectInput.value || '').replace(/\s+/g, ' ').trim();
    const date = String(dateInput.value || '').trim();
    if (!subject || !api.isValidDateString(date)) {
      setExamEditorStatus('Enter a subject and a valid exam date.');
      return;
    }
    const current = loadSavedExams();
    const duplicate = current.some((examEntry) => (
      examEntry.subject.toLowerCase() === subject.toLowerCase() && examEntry.date === date
    ));
    if (duplicate) {
      setExamEditorStatus('That exam is already saved.');
      return;
    }
    if (current.length >= (api.MAX_EXAMS || 20)) {
      setExamEditorStatus('You can save up to 20 exams. Remove one first.');
      return;
    }
    const saved = api.saveExams(api.addExam(current, { subject, date }));
    if (!saved) {
      setExamEditorStatus('Couldn\u2019t save exams on this device. Storage may be unavailable.');
      return;
    }
    subjectInput.value = '';
    dateInput.value = '';
    renderExamPlanner();
    setExamEditorStatus('Exam saved.');
  }

  function removeExamFromEditor(subject, date) {
    const api = examPlannerApi();
    if (!api || typeof api.removeExam !== 'function') return;
    const saved = api.saveExams(api.removeExam(loadSavedExams(), subject, date));
    if (!saved) {
      setExamEditorStatus('Couldn\u2019t save exams on this device. Storage may be unavailable.');
      return;
    }
    renderExamPlanner();
    setExamEditorStatus('Exam removed.');
  }

  function renderRecentActivity() {
    const container = document.getElementById('recentActivity');
    if (!container) return;
    const section = container.closest('.dashboard-section') || container;
    section.style.display = 'none';
  }

  async function renderSoaPortalBanner() {
    const container = document.getElementById('soaPortalBanner');
    if (!container) return;

    try {
      const response = await dedupeGet('/soa/status');
      const connection = response.connection || {};
      const portalEnabled = response.portalEnabled !== false;
      const hasImportedData = Boolean(connection.hasImportedData);
      const isConnected = Boolean(connection.connected);

      let title = 'Connect your SOA portal';
      let copy = 'Import personal info, contact info, qualifications, attendance, and marks from the official SOA portal into ITERasn hub.';
      let primaryLabel = 'Connect SOA Portal';
      let primaryHref = '/connect-portal.html';
      let secondaryLabel = hasImportedData ? 'Open SOA Data' : 'View Attendance';
      let secondaryHref = hasImportedData ? '/dashboard/student-personal-info.html' : '/dashboard/student-attendance.html';

      if (!portalEnabled && hasImportedData) {
        title = 'Saved SOA data is available';
        copy = `Live SOA import is unavailable right now, but your saved SOA data${connection.lastSynced ? ` from ${formatDateTime(connection.lastSynced)}` : ''} is still available inside the app.`;
        primaryLabel = 'Open SOA Data';
        primaryHref = '/dashboard/student-personal-info.html';
        secondaryLabel = 'Connect Later';
        secondaryHref = '/connect-portal.html';
      } else if (!portalEnabled) {
        title = 'Live SOA import is unavailable';
        copy = 'You can keep using the dashboard and switch to demo mode from the connect page until live SOA import becomes available again.';
        primaryLabel = 'Open Connect Page';
        primaryHref = '/connect-portal.html';
        secondaryLabel = 'View Marks';
        secondaryHref = '/dashboard/student-marks.html';
      } else if (isConnected) {
        title = 'SOA portal connected';
        copy = `Your SOA data is linked${connection.lastSynced ? ` and was last synced on ${formatDateTime(connection.lastSynced)}` : ''}. Attendance and marks will fall back to this import when native records are missing.`;
        primaryLabel = 'Open SOA Data';
        primaryHref = '/dashboard/student-personal-info.html';
        secondaryLabel = 'Refresh Import';
        secondaryHref = '/connect-portal.html';
      } else if (hasImportedData) {
        title = 'Saved SOA import available';
        copy = `You have saved SOA data${connection.lastSynced ? ` from ${formatDateTime(connection.lastSynced)}` : ''}. Reconnect to refresh it from the official portal.`;
        primaryLabel = 'Open SOA Data';
        primaryHref = '/dashboard/student-personal-info.html';
        secondaryLabel = 'Reconnect';
        secondaryHref = '/connect-portal.html';
      }

      container.innerHTML = `
        <div class="soa-banner-shell">
          <div class="soa-banner-copy">
            <h3>${APP.sanitize(title)}</h3>
            <p>${APP.sanitize(copy)}</p>
          </div>
          <div class="soa-banner-actions">
            <a class="soa-banner-btn" href="${primaryHref}">${APP.sanitize(primaryLabel)}</a>
            <a class="soa-banner-link" href="${secondaryHref}">${APP.sanitize(secondaryLabel)}</a>
          </div>
        </div>
      `;
    } catch (_) {
      container.innerHTML = `
        <div class="soa-banner-shell">
          <div class="soa-banner-copy">
            <h3>Connect your SOA portal</h3>
            <p>We couldn't check your SOA portal connection right now. You can still open the connect page to import your official SOA attendance, marks, and personal information into ITERasn hub.</p>
          </div>
          <div class="soa-banner-actions">
            <a class="soa-banner-btn" href="/connect-portal.html">Connect SOA Portal</a>
          </div>
        </div>
      `;
    }
  }
})();
