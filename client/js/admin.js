(function(){
  'use strict';

  // Auth check
  if (typeof APP === 'undefined' || !APP.isAuthenticated() || APP.getUserRole() !== 'admin') {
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
  const AI_STATUS_REFRESH_INTERVAL_MS = 60 * 1000;
  let aiStatusRefreshTimer = null;
  // Last successfully loaded stats, kept so app:themechange can re-render
  // the charts (their tick/grid/legend colours are baked at creation).
  let lastStats = null;

  // Client-side cache with TTL (5 minutes)
  const CACHE_TTL = 5 * 60 * 1000;
  const dataCache = {
    get(key) {
      try {
        const cached = sessionStorage.getItem(`admin_${key}`);
        if (cached) {
          const { data, timestamp } = JSON.parse(cached);
          if (Date.now() - timestamp < CACHE_TTL) {
            return data;
          }
          sessionStorage.removeItem(`admin_${key}`);
        }
      } catch (_) {}
      return null;
    },
    set(key, data) {
      try {
        sessionStorage.setItem(`admin_${key}`, JSON.stringify({
          data,
          timestamp: Date.now()
        }));
      } catch (_) {}
    }
  };

  document.addEventListener('DOMContentLoaded', init);

  async function init(){
    // Welcome name - immediate
    const nameEl = document.getElementById('adminName');
    if (nameEl) nameEl.textContent = user.name || 'Admin';

    bindAiStatusActions();
    loadAiServiceStatus();
    aiStatusRefreshTimer = window.setInterval(() => {
      loadAiServiceStatus({ silent: true });
    }, AI_STATUS_REFRESH_INTERVAL_MS);

    // Render static content immediately
    loadRecentActivity();

    // Load all data in parallel for faster loading
    const [loadedStats, approvals] = await Promise.all([
      getAdminStats(),
      loadPendingApprovals()
    ]);
    // null means the stats request failed: tiles keep their '--' placeholder
    // (never a fabricated 0) and the charts say "unavailable" rather than
    // claiming there is no data.
    const stats = loadedStats || {};
    
    // Update stats as soon as data is available
    const totalUsers = stats.totalUsers != null
      ? stats.totalUsers
      : (stats.totalStudents != null ? (stats.totalStudents || 0) + (stats.totalTeachers || 0) + (stats.totalAdmins || 0) : null);
    setText('totalUsers', totalUsers != null ? totalUsers : '--');
    setText('totalStudents', stats.totalStudents ?? '--');
    setText('totalTeachers', stats.totalTeachers ?? '--');
    setText('pendingApprovals', stats.pendingApprovals ?? pendingApprovalCount ?? '--');
    setText('totalFiles', stats.totalFiles ?? '--');
    setText('totalAssignments', stats.totalAssignments ?? '--');
    setText('totalEvents', stats.totalEvents ?? '--');
    setText('avgAttendance', stats.avgAttendance != null ? stats.avgAttendance + '%' : '--');
    // Undefined (request failed, or stats cached before portalHealth
    // existed) stays '--': only a real 0 may render as a zero.
    const portalHealth = stats.portalHealth || {};
    setText('portalConnected', portalHealth.connected != null && stats.totalStudents != null
      ? `${portalHealth.connected}/${stats.totalStudents}`
      : '--');
    setText('portalNeverSynced', portalHealth.neverSynced != null ? `${portalHealth.neverSynced} never synced` : '-- never synced');

    // Load charts
    if (loadedStats) {
      lastStats = loadedStats;
      renderUserChart(loadedStats);
      renderDepartmentChart(loadedStats);
    } else {
      const userChartEl = document.getElementById('userChart');
      if (userChartEl) {
        userChartEl.setAttribute('aria-label', 'User distribution chart unavailable');
        showChartEmptyState(userChartEl, '// Stats unavailable');
      }
      const deptChartEl = document.getElementById('deptChart');
      if (deptChartEl) {
        deptChartEl.setAttribute('aria-label', 'Department chart unavailable');
        showChartEmptyState(deptChartEl, '// Stats unavailable');
      }
    }
  }

  function bindAiStatusActions() {
    // The diagnostics endpoint requires a Bearer token, which a plain
    // <a href> navigation cannot carry (server answers 401). Fetch it with
    // the token like the panel above, then open the JSON in a new tab
    // (falling back to a download if the popup is blocked).
    const diagnosticsLink = document.getElementById('aiDiagnosticsLink');
    if (diagnosticsLink && diagnosticsLink.dataset.bound !== 'true') {
      diagnosticsLink.dataset.bound = 'true';
      diagnosticsLink.addEventListener('click', async (event) => {
        event.preventDefault();
        try {
          const token = APP.Storage.get('accessToken');
          const target = diagnosticsLink.getAttribute('href') || '/api/health/ai-service';
          const response = await fetch(target, {
            method: 'GET',
            cache: 'no-store',
            credentials: 'same-origin',
            headers: token ? { Authorization: `Bearer ${token}` } : {}
          });
          if (!response.ok) throw new Error(`Health endpoint returned ${response.status}`);
          const data = await response.json();
          const objectUrl = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
          const opened = window.open(objectUrl, '_blank');
          if (!opened) {
            const downloadLink = document.createElement('a');
            downloadLink.href = objectUrl;
            downloadLink.download = 'ai-service-status.json';
            document.body.appendChild(downloadLink);
            downloadLink.click();
            downloadLink.remove();
          }
          setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
        } catch (error) {
          console.error('Error opening AI diagnostics:', error);
          if (window.Toast && typeof window.Toast.error === 'function') {
            window.Toast.error(`Could not open AI diagnostics: ${error.message || 'request failed'}`);
          }
        }
      });
    }

    const refreshButton = document.getElementById('refreshAiStatusBtn');
    if (!refreshButton || refreshButton.dataset.bound === 'true') return;

    refreshButton.addEventListener('click', () => {
      loadAiServiceStatus();
    });
    refreshButton.dataset.bound = 'true';

    window.addEventListener('pagehide', () => {
      if (aiStatusRefreshTimer) {
        clearInterval(aiStatusRefreshTimer);
        aiStatusRefreshTimer = null;
      }
    }, { once: true });
  }

  function setText(id, txt){ 
    const el = document.getElementById(id); 
    if (el) el.textContent = txt; 
  }

  function setHtml(id, html) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
  }

  function formatCheckedAt(timestamp) {
    if (!timestamp) return 'Checked just now';

    try {
      return `Checked ${new Date(timestamp).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit'
      })}`;
    } catch (_) {
      return 'Checked just now';
    }
  }

  function applyAiBadge(elementId, text, tone) {
    const element = document.getElementById(elementId);
    if (!element) return;

    element.className = `ai-service-pill ai-service-pill-${tone}`;
    element.textContent = text;
  }

  function renderAiRecommendations(items, statusTone) {
    const container = document.getElementById('aiServiceRecommendations');
    if (!container) return;

    if (!Array.isArray(items) || items.length === 0) {
      container.innerHTML = statusTone === 'error'
        ? '<div class="ai-recommendation-item">Configure OPENROUTER_API_KEY or GEMINI_API_KEY on the server, then click Refresh to verify provider health.</div>'
        : '<div class="ai-recommendation-item">No immediate action needed. The AI providers look usable from the health endpoint.</div>';
      return;
    }

    container.innerHTML = items.map((item) => `
      <div class="ai-recommendation-item">${escapeHtml(item)}</div>
    `).join('');
  }

  function renderAiStatus(state) {
    setText('aiServiceStatusText', state.statusText);
    setText('aiOpenRouterState', state.openRouterText);
    setText('aiGeminiState', state.geminiText);
    setText('aiServiceCheckedAt', state.checkedAtText);
    setText('aiServiceSummary', state.summary);
    setText('aiDiagnosticsText', state.diagnosticsPath || '/api/health/ai-service');

    const diagnosticsLink = document.getElementById('aiDiagnosticsLink');
    if (diagnosticsLink) {
      diagnosticsLink.href = state.diagnosticsPath || '/api/health/ai-service';
    }

    applyAiBadge('aiServiceStatusBadge', state.statusBadgeText, state.statusTone);
    applyAiBadge('aiOpenRouterBadge', state.openRouterBadgeText, state.openRouterTone);
    applyAiBadge('aiGeminiBadge', state.geminiBadgeText, state.geminiTone);
    renderAiRecommendations(state.recommendations, state.statusTone);
  }

  async function loadAiServiceStatus(options = {}) {
    const silent = options.silent === true;
    const refreshButton = document.getElementById('refreshAiStatusBtn');

    if (refreshButton) {
      refreshButton.disabled = true;
      refreshButton.textContent = silent ? 'Auto Refreshing...' : 'Refreshing...';
    }

    if (!silent) {
      renderAiStatus({
        statusText: 'Checking live provider status...',
        openRouterText: 'Checking...',
        geminiText: 'Checking...',
        checkedAtText: 'Checking...',
        summary: 'Requesting the latest AI diagnostics from the server.',
        diagnosticsPath: '/api/health/ai-service',
        statusBadgeText: 'Pending',
        statusTone: 'pending',
        openRouterBadgeText: 'Unknown',
        openRouterTone: 'pending',
        geminiBadgeText: 'Unknown',
        geminiTone: 'pending',
        recommendations: ['Waiting for the health endpoint to respond...']
      });
    }

    try {
      const token = APP.Storage.get('accessToken');
      const response = await fetch('/api/health/ai-service', {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });

      if (!response.ok) {
        throw new Error(`Health endpoint returned ${response.status}`);
      }

      const data = await response.json();
      const overallAvailable = data.status === 'available';
      const openRouterConfigured = Boolean(data.services?.openRouter?.configured);
      const openRouterAvailable = Boolean(data.services?.openRouter?.available);
      const geminiConfigured = Boolean(data.services?.gemini?.configured);

      renderAiStatus({
        statusText: overallAvailable ? 'AI replies should be available' : 'AI replies are currently blocked',
        openRouterText: openRouterAvailable
          ? 'Configured and available'
          : (openRouterConfigured ? 'Configured but unavailable' : 'Not configured'),
        geminiText: geminiConfigured ? 'Configured as fallback' : 'Not configured',
        checkedAtText: formatCheckedAt(data.timestamp),
        summary: overallAvailable
          ? 'The health endpoint reports at least one working AI provider. If the chatbot still falls back, inspect runtime request failures next.'
          : 'The server says no AI provider is currently available. Configure an API key on Render to enable full chatbot replies.',
        diagnosticsPath: '/api/health/ai-service',
        statusBadgeText: overallAvailable ? 'Available' : 'Unavailable',
        statusTone: overallAvailable ? 'ok' : 'error',
        openRouterBadgeText: openRouterAvailable ? 'Live' : (openRouterConfigured ? 'Issue' : 'Missing'),
        openRouterTone: openRouterAvailable ? 'ok' : (openRouterConfigured ? 'error' : 'pending'),
        geminiBadgeText: geminiConfigured ? 'Ready' : 'Missing',
        geminiTone: geminiConfigured ? 'neutral' : 'pending',
        recommendations: Array.isArray(data.recommendations) ? data.recommendations : []
      });
    } catch (error) {
      console.error('Error loading AI service status:', error);
      renderAiStatus({
        statusText: 'AI diagnostics request failed',
        openRouterText: 'Unknown',
        geminiText: 'Unknown',
        checkedAtText: 'Check failed',
        summary: 'The dashboard could not fetch `/api/health/ai-service`. Verify the backend is running and reachable.',
        diagnosticsPath: '/api/health/ai-service',
        statusBadgeText: 'Error',
        statusTone: 'error',
        openRouterBadgeText: 'Unknown',
        openRouterTone: 'pending',
        geminiBadgeText: 'Unknown',
        geminiTone: 'pending',
        recommendations: [
          `Request failed: ${error.message}`,
          'Open /api/health/ai-service directly to inspect the backend response.',
          'If this is Render, check service logs for startup or environment variable issues.'
        ]
      });
    } finally {
      if (refreshButton) {
        refreshButton.disabled = false;
        refreshButton.textContent = 'Refresh';
      }
    }
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // For onclick="fn('${...}')" contexts: escapeHtml's &#39; is decoded back to
  // a quote by the HTML parser before the JS runs, so it cannot protect a
  // JS string literal. Escape for the JS string first, then the attribute.
  function jsId(value) {
    return String(value ?? '').replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  }

  async function getAdminStats(){
    // Check cache first
    const cached = dataCache.get('stats');
    if (cached) return cached;
    
    try {
      const r = await APP.API.get('/admin/stats');
      const stats = r.data || {};
      dataCache.set('stats', stats);
      return stats;
    } catch(err) {
      console.error('Error loading admin stats:', err);
      // null (not {}): a failed load must not look like a genuine zero.
      return null;
    }
  }

  // Mirrors client/js/teacher.js so both dashboards show the same
  // consistent empty state when there is no chart data to draw.
  function showChartEmptyState(canvas, message){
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
    msg.textContent = message || '// No user data yet';
  }

  function clearChartState(canvas){
    const wrapper = canvas.parentElement;
    if (!wrapper) return;
    const msg = wrapper.querySelector('.chart-empty-state');
    if (msg) msg.remove();
    canvas.style.display = '';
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

  function renderUserChart(stats){
    const el = document.getElementById('userChart');
    if (!el) return;
    if (typeof Chart === 'undefined') {
      el.setAttribute('aria-label', 'User distribution chart unavailable');
      showChartEmptyState(el, '// Chart unavailable');
      return;
    }

    const students = stats.totalStudents ?? 0;
    const teachers = stats.totalTeachers ?? 0;
    const admins = stats.totalAdmins ?? 0;

    // Genuinely no users yet - don't fabricate data. (A failed stats load
    // never reaches here; init shows the unavailable state instead.)
    if (students === 0 && teachers === 0 && admins === 0) {
      el.setAttribute('aria-label', 'User distribution chart: no user data yet');
      showChartEmptyState(el);
      return;
    }

    clearChartState(el);
    el.setAttribute('aria-label', `User distribution chart: ${students} students, ${teachers} teachers, ${admins} admins`);

    try {
      const existing = typeof Chart.getChart === 'function' ? Chart.getChart(el) : null;
      if (existing) existing.destroy();
      new Chart(el, {
        type: 'doughnut',
        data: {
          labels: ['Students', 'Teachers', 'Admins'],
          datasets: [{
            data: [
              students,
              teachers,
              admins
            ],
            backgroundColor: ['#6366f1', '#22c55e', '#f59e0b'],
            borderWidth: 0
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: {
              position: 'bottom',
              labels: {
                color: chartTextColor(),
                font: { size: 13 }
              }
            }
          }
        }
      });
    } catch(err) {
      console.error('Chart error:', err);
      el.setAttribute('aria-label', 'User distribution chart unavailable');
      showChartEmptyState(el, '// Chart unavailable');
    }
  }

  function renderDepartmentChart(stats){
    const el = document.getElementById('deptChart');
    if (!el) return;
    if (typeof Chart === 'undefined') {
      el.setAttribute('aria-label', 'Department chart unavailable');
      showChartEmptyState(el, '// Chart unavailable');
      return;
    }

    const departments = stats.departments || [];
    if (!departments.length) {
      el.setAttribute('aria-label', 'Department chart: no department data yet');
      showChartEmptyState(el);
      return;
    }

    clearChartState(el);
    el.setAttribute('aria-label', `Department chart: ${departments.map(d => `${d.name} ${d.total ?? d.count ?? 0}`).join(', ')}`);

    try {
      const existing = typeof Chart.getChart === 'function' ? Chart.getChart(el) : null;
      if (existing) existing.destroy();
      new Chart(el, {
        type: 'bar',
        data: {
          labels: departments.map(d => d.name),
          datasets: [{
            // /admin/stats counts every user per department (all roles), so
            // this series is users, not students only.
            label: 'Users',
            // /admin/stats sends {name, total}; `count` is the older field name.
            data: departments.map(d => d.total ?? d.count ?? 0),
            backgroundColor: '#d71921',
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
              ticks: { color: chartTextColor(), precision: 0 },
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
      el.setAttribute('aria-label', 'Department chart unavailable');
      showChartEmptyState(el, '// Chart unavailable');
    }
  }

  // main.js dispatches app:themechange on window after toggling
  // body.light-theme (click and cross-tab sync). Legend/tick/grid colours
  // are baked into a chart at creation, so re-render both charts from the
  // last loaded stats without refetching. The stored-handler guard keeps
  // exactly one listener if this script is ever re-evaluated.
  const adminThemeChangeHandler = () => {
    if (!lastStats) return;
    renderUserChart(lastStats);
    renderDepartmentChart(lastStats);
  };
  if (window.__adminThemeChangeHandler) {
    window.removeEventListener('app:themechange', window.__adminThemeChangeHandler);
  }
  window.__adminThemeChangeHandler = adminThemeChangeHandler;
  window.addEventListener('app:themechange', adminThemeChangeHandler);

  // Set by loadPendingApprovals(); /admin/stats has no pending count of its own.
  let pendingApprovalCount = null;

  // Ids with an approve/reject request already in flight (mirrors
  // client/js/pages/admin-approvals.js). Disabling the row's buttons stops a
  // second click in practice; this set also stops a duplicate invocation
  // (keyboard repeat, programmatic call, a row re-rendered enabled by a
  // reload for a different in-flight review) from posting the same review
  // twice. Shared by approve and reject so the opposite action cannot race
  // the first request for the same id.
  const approvalReviewInFlight = new Set();

  async function loadPendingApprovals(){
    const tbody = document.getElementById('approvalsTableBody');
    const countBadge = document.getElementById('approvalCount');
    if (!tbody) return;

    try {
      const response = await APP.API.get('/admin/approvals');
      var approvals = response.data || [];
    } catch(err) {
      console.error('Error loading approvals:', err);
      pendingApprovalCount = null;
      setText('pendingApprovals', '--');
      if (countBadge) countBadge.textContent = '';
      tbody.innerHTML = `
        <tr><td colspan="5" style="text-align:center; padding: 2rem; color: var(--color-error);">
          Error loading approvals
          <button class="btn-small btn-secondary" onclick="loadPendingApprovals()" style="margin-left: 0.75rem;">Retry</button>
        </td></tr>`;
      return;
    }

    pendingApprovalCount = approvals.length;
    // Keep the headline tile in sync too (approve/reject reload this list).
    setText('pendingApprovals', approvals.length);
    if (countBadge) countBadge.textContent = approvals.length;

    if (approvals.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding: 2rem; font-family: \'IBM Plex Mono\', ui-monospace, monospace; letter-spacing: 0.08em; color: var(--text-secondary);">NO PENDING ITEMS</td></tr>';
      return;
    }

    tbody.innerHTML = approvals.map(a => {
        const date = new Date(a.created_at);
        const dateStr = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        const typeColors = {
          note: 'primary',
          notes: 'primary',
          assignment: 'warning',
          assignments: 'warning',
          pyq: 'success',
          event: 'info',
          events: 'info',
          announcement: 'info',
          announcements: 'info'
        };
        const itemType = a.category || a.type || 'file';
        // hasOwnProperty: a category like "toString"/"constructor" must fall
        // back to a whitelisted class, not interpolate a built-in's text
        // (mirrors client/js/pages/admin-approvals.js).
        const typeColor = Object.prototype.hasOwnProperty.call(typeColors, itemType) ? typeColors[itemType] : 'primary';
        // File records carry original_name (see POST /files and GET
        // /admin/approvals); there is no title/file_name field on them.
        const itemTitle = a.title || a.original_name || a.file_name || 'Untitled';

        return `
          <tr data-id="${escapeHtml(String(a.id ?? ''))}">
            <td><span class="badge badge-${typeColor}">${escapeHtml(itemType.toUpperCase())}</span></td>
            <td>${escapeHtml(a.uploaded_by_name || a.uploaded_by || 'Unknown')}</td>
            <td><strong>${escapeHtml(itemTitle)}</strong></td>
            <td>${escapeHtml(dateStr)}</td>
            <td class="action-btns">
              <div style="display: flex; gap: 0.5rem; flex-wrap: wrap;">
                <button type="button" class="btn-small btn-success" onclick="approveItem('${jsId(a.id)}')" title="Approve" aria-label="Approve ${escapeHtml(itemTitle)}">
                  ✓
                </button>
                <button type="button" class="btn-small btn-danger" onclick="rejectItem('${jsId(a.id)}')" title="Reject" aria-label="Reject ${escapeHtml(itemTitle)}">
                  ✕
                </button>
              </div>
            </td>
          </tr>
        `;
      }).join('');
  }

  async function loadRecentActivity(){
    const container = document.getElementById('recentActivity');
    if (!container) return;

    container.innerHTML = '<div class="activity-item"><div class="activity-description" style="font-family: \'IBM Plex Mono\', ui-monospace, monospace; letter-spacing: 0.08em; color: var(--text-secondary);">LOADING ACTIVITY…</div></div>';

    let logs;
    try {
      const response = await APP.API.get('/admin/activity-log?limit=7');
      logs = response.data || [];
    } catch (err) {
      console.error('Error loading activity log:', err);
      container.innerHTML = '<div class="activity-item"><div class="activity-description" style="font-family: \'IBM Plex Mono\', ui-monospace, monospace; letter-spacing: 0.08em; color: var(--text-secondary);">ACTIVITY UNAVAILABLE — COULD NOT REACH THE SERVER</div></div>';
      return;
    }

    if (!logs.length) {
      container.innerHTML = '<div class="activity-item"><div class="activity-description" style="font-family: \'IBM Plex Mono\', ui-monospace, monospace; letter-spacing: 0.08em; color: var(--text-secondary);">NO RECENT ACTIVITY</div></div>';
      return;
    }

    container.innerHTML = logs.map(a => {
      const who = a.actor_name || a.user_name || a.user_id || 'System';
      const what = a.summary || a.action || a.details || 'activity';
      const when = a.created_at || a.timestamp;
      const timeStr = when ? new Date(when).toLocaleString() : '';
      return `
      <div class="activity-item">
        <div class="activity-header">
          <span class="activity-user">${escapeHtml(String(who))}</span>
          <span class="activity-time">${escapeHtml(timeStr)}</span>
        </div>
        <div class="activity-description">${escapeHtml(String(what))}</div>
      </div>
    `;}).join('');
  }

  // Make functions global for onclick handlers
  window.loadPendingApprovals = loadPendingApprovals;

  async function reviewDashboardApproval(id, action) {
    const key = String(id ?? '');
    if (!key || approvalReviewInFlight.has(key)) return;
    approvalReviewInFlight.add(key);
    const isApprove = action === 'approve';
    // Match on the decoded data-id value instead of building a selector
    // string: no escaping layer (CSS.escape or otherwise) can mis-match.
    const row = Array.from(document.querySelectorAll('#approvalsTableBody tr[data-id]')).find((candidate) => candidate.dataset.id === key) || null;
    if (row) {
      row.style.opacity = '0.45';
      row.querySelectorAll('button').forEach(b => b.disabled = true);
    }
    try {
      await APP.API.post(isApprove ? `/files/approve/${encodeURIComponent(key)}` : `/admin/approvals/${encodeURIComponent(key)}/reject`, {});
      if (isApprove) Toast.success('Item approved successfully', 'Success');
      else Toast.warning('Item rejected', 'Rejected');
    } catch (err) {
      console.error(isApprove ? 'Approve failed:' : 'Reject failed:', err);
      Toast.error(`${isApprove ? 'Approve' : 'Reject'} failed: ${err.message || 'request failed'}`);
    } finally {
      // Server truth on settle, success or failure: the reloaded queue
      // resets the row (re-enabling its buttons if still pending), header
      // count and pending tile from /admin/approvals. Replaces the old
      // delayed reload, which also left a stale row behind after a
      // failed review. A refresh failure must not mask the review outcome
      // above; loadPendingApprovals renders its own error+Retry state.
      try {
        await loadPendingApprovals();
      } catch (refreshErr) {
        console.error('Queue refresh after review failed:', refreshErr);
      }
      approvalReviewInFlight.delete(key);
    }
  }

  window.approveItem = function(id) {
    return reviewDashboardApproval(id, 'approve');
  };

  window.rejectItem = function(id) {
    return reviewDashboardApproval(id, 'reject');
  };

})();
