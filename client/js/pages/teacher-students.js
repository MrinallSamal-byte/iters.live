// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('teacher')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires teacher role');
  }
})();

class TeacherStudentsPage {
  constructor() {
    this.students = [];
    this.filtered = [];
    this.page = 1;
    this.pageSize = 20;
    this.currentView = 'table';
    // Data-state flags: while neither loaded nor failed, filter/view calls
    // must not overwrite the Loading placeholders with fake empty/zero
    // counts; after a failed load they must not erase the error state.
    // load() re-applies the current filter values once data arrives.
    this.loaded = false;
    this.loadFailed = false;
    this._lastFocused = null;
  }

  init() {
    this.bind();
    this.load();
  }

  bind() {
    // Local debounce: do not depend on main.js having defined the global
    // `debounce` first (a missing global would throw and abort init/load).
    const debounceLocal = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
    const search = document.getElementById('searchInput');
    search?.addEventListener('input', debounceLocal(() => this.applyLocalFilters(), 350));
    ['deptFilter', 'yearFilter', 'sectionFilter'].forEach(id => {
      document.getElementById(id)?.addEventListener('change', () => this.applyLocalFilters());
    });

    // Chart tick/grid/bar colours are baked in at creation; main.js
    // dispatches app:themechange after flipping body.light-theme (also on
    // cross-tab storage sync). Re-render from the loaded roster so the
    // chart follows the theme instead of keeping the old palette until
    // reload. Also retries creation if Chart.js was unavailable earlier.
    window.addEventListener('app:themechange', () => {
      if (this.loaded && !this.loadFailed) this.renderPerformanceChart();
    });

    const modal = document.getElementById('studentModal');
    if (modal) {
      modal.addEventListener('click', (event) => {
        if (event.target === modal) closeStudentModal();
      });
    }
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && modal && modal.style.display === 'flex') closeStudentModal();
    });
  }

  authHeaders() {
    const t = window.APP?.Storage?.get?.('accessToken');
    return t ? { Authorization: `Bearer ${t}` } : {};
  }

  escape(str) { return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  // Escape for a single-quoted JS string inside a double-quoted onclick
  // attribute: backslash/quote/newline for JS, & " < > for the attribute.
  jsId(id) { return String(id ?? '').replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n'); }

  async load() {
    try {
      const resp = await fetch('/api/mobile/teacher/students', { headers: this.authHeaders() });
      // Parse anyway so a server error message/status is not swallowed.
      const payload = await resp.json().catch(() => null);
      if (!resp.ok || !payload || payload.success === false) {
        throw new Error(payload?.message || payload?.error || `Request failed (${resp.status})`);
      }
      this.students = Array.isArray(payload.data) ? payload.data : [];
      this.loaded = true;
      this.loadFailed = false;
      this.applyLocalFilters();
      this.renderAttention();
    } catch (err) {
      console.error('Load students failed:', err);
      // Sample roster only in explicit prototype/demo mode. A real teacher must
      // never see invented students as if they were their own.
      // dummy-data.js (32 KB) is fetched lazily on this demo-only path instead
      // of a defer tag on every load; a failed fetch falls through to the
      // error state below, exactly as a missing DummyData did before.
      if (window.PROTOTYPE_MODE && typeof DummyData === 'undefined') {
        await new Promise((resolve) => {
          const script = document.createElement('script');
          script.src = '/js/dummy-data.js';
          script.onload = resolve;
          script.onerror = resolve;
          document.head.appendChild(script);
        });
      }
      if (window.PROTOTYPE_MODE && typeof DummyData !== 'undefined' && DummyData.getTeacherStudents) {
        const result = DummyData.getTeacherStudents({ limit: 50 });
        this.students = Array.isArray(result?.data) ? result.data : [];
        this.loaded = true;
        this.loadFailed = false;
        this.applyLocalFilters();
        this.renderAttention();
        console.log('Loaded dummy student data (prototype mode)');
      } else {
        this.students = [];
        this.filtered = [];
        this.loaded = false;
        this.loadFailed = true;
        this.renderLoadError();
        if (window.APP && typeof APP.showToast === 'function') APP.showToast('Could not load students', 'error');
      }
    }
  }

  // Error state distinct from a genuine empty roster: stats stay at their
  // '--' placeholders (not fake zeroes), and every section says the data
  // could not be loaded instead of "No students found" / "Loading…".
  // Idempotent: filter/view interactions while loadFailed re-assert it.
  renderLoadError() {
    const setEl = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    setEl('totalStudents', '--');
    setEl('avgPerformance', '--%');
    setEl('lowPerformers', '--');
    setEl('topPerformers', '--');
    setEl('studentCount', '');
    const msg = 'Could not load your students. Check your connection and refresh.';
    const body = document.getElementById('studentsTableBody');
    if (body) body.innerHTML = `<tr><td colspan="10" class="loading-text">${msg}</td></tr>`;
    const grid = document.getElementById('cardView');
    if (grid) grid.innerHTML = `<div class="loading-text">${msg}</div>`;
    const list = document.getElementById('attentionList');
    if (list) list.innerHTML = `<div class="loading-text">${msg}</div>`;
    const pager = document.getElementById('stuPager');
    if (pager) pager.innerHTML = '';
    if (typeof Chart !== 'undefined' && window.__perfChart instanceof Chart) {
      window.__perfChart.destroy();
      window.__perfChart = null;
    }
    this.setPerfChartSummary('Class performance distribution unavailable because student data could not be loaded.');
  }

  setPerfChartSummary(text) {
    // Single source for the text alternative: the canvas aria-label stays
    // generic and points here via aria-describedby, avoiding a duplicate
    // announcement from setting both to the same counts sentence.
    const summary = document.getElementById('perfChartSummary');
    if (summary) summary.textContent = text;
  }

  applyLocalFilters() {
    // Still loading: preserve the Loading placeholders. load() re-applies
    // whatever filter values are in the DOM when the roster arrives, so
    // typing/selecting during the fetch is not lost and does not flash a
    // fake empty roster with zeroed stats.
    if (!this.loaded) {
      if (this.loadFailed) this.renderLoadError();
      return;
    }
    const dept = document.getElementById('deptFilter')?.value || '';
    const year = document.getElementById('yearFilter')?.value || '';
    const section = document.getElementById('sectionFilter')?.value || '';
    const q = (document.getElementById('searchInput')?.value || '').trim().toLowerCase();

    this.filtered = this.students.filter(s => {
      if (!s) return false;
      if (dept && String(s.department || '').toUpperCase() !== String(dept).toUpperCase()) return false;
      if (year && String(s.year ?? '') !== year) return false;
      if (section && String(s.section || '').toUpperCase() !== String(section).toUpperCase()) return false;
      // The placeholder promises name or roll-no search, and the Roll No
      // column shows s.id, so include id alongside name/registration no.
      if (q && !`${s.name || ''} ${s.registration_number || ''} ${s.id ?? ''}`.toLowerCase().includes(q)) return false;
      return true;
    });

    this.page = 1;
    this.updateStats();
    this.renderCurrentView();
    this.renderPagination();
  }

  updateStats() {
    const setEl = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    const count = document.getElementById('studentCount');
    if (count) count.textContent = `(${this.filtered.length})`;
    setEl('totalStudents', this.filtered.length);
    if (!this.filtered.length) { setEl('avgPerformance', '--%'); setEl('lowPerformers', 0); setEl('topPerformers', 0); return; }
    const avgMarks = Math.round(this.filtered.reduce((sum, s) => sum + Number(s.avg_marks || 0), 0) / this.filtered.length);
    setEl('avgPerformance', `${avgMarks}%`);
    setEl('lowPerformers', this.filtered.filter(s => Number(s.avg_marks || 0) < 50).length);
    setEl('topPerformers', this.filtered.filter(s => Number(s.avg_marks || 0) >= 85).length);
  }

  renderCurrentView() {
    if (!this.loaded) {
      if (this.loadFailed) this.renderLoadError();
      return;
    }
    if (this.currentView === 'table') this.renderTable();
    else this.renderCards();
  }

  renderTable() {
    const body = document.getElementById('studentsTableBody');
    if (!body) return;

    if (!this.filtered.length) {
      body.innerHTML = '<tr><td colspan="10" class="loading-text">No students found</td></tr>';
      return;
    }

    const pageItems = this.filtered.slice((this.page - 1) * this.pageSize, this.page * this.pageSize);
    body.innerHTML = pageItems.map(s => this.rowHtml(s)).join('');
  }

  rowHtml(s) {
    const att = Number(s.attendance_percent || 0);
    const marks = Number(s.avg_marks || 0);
    let badgeClass = 'performance-average';
    let badgeText = 'Average';
    if (marks >= 85) { badgeClass = 'performance-excellent'; badgeText = 'Excellent'; }
    else if (marks >= 70) { badgeClass = 'performance-good'; badgeText = 'Good'; }
    else if (marks < 50) { badgeClass = 'performance-poor'; badgeText = 'Poor'; }
    const attColor = att >= 75 ? 'var(--success)' : (att >= 60 ? 'var(--warning)' : 'var(--danger)');

    return `
      <tr>
        <td>
          <img src="/assets/default-avatar.svg"
               alt="${this.escape(s.name)}"
               class="student-photo">
        </td>
        <td>${this.escape(String(s.id ?? '-'))}</td>
        <td>${this.escape(s.registration_number || '-')}</td>
        <td>
          <div style="font-weight: 500;">${this.escape(s.name || '-')}</div>
          <div style="font-size: 0.75rem; color: var(--text-secondary);">${this.escape(s.email || '-')}</div>
        </td>
        <td>${this.escape(s.department || '-')}</td>
        <td>${this.escape(s.year ?? '-')}</td>
        <td>${this.escape(s.section || '-')}</td>
        <td>
          <div style="display: flex; align-items: center; gap: 0.5rem;">
            <div style="flex: 1; height: 6px; background: var(--bg-tertiary); border-radius: 0; width: 60px;">
              <div style="width: ${att}%; height: 100%; background: ${attColor}; border-radius: 0;"></div>
            </div>
            <span style="font-size: 0.85rem; font-weight: 600;">${att}%</span>
          </div>
        </td>
        <td><span class="performance-badge ${badgeClass}">${badgeText}</span></td>
        <td>
          <button type="button" class="btn-icon" title="View Details" aria-label="View student details" onclick="viewStudent('${this.jsId(s.id)}')">
            <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.5"/></svg>
          </button>
        </td>
      </tr>
    `;
  }

  renderCards() {
    const grid = document.getElementById('cardView');
    if (!grid) return;

    if (!this.filtered.length) {
      grid.innerHTML = '<div class="loading-text">No students found</div>';
      return;
    }

    const pageItems = this.filtered.slice((this.page - 1) * this.pageSize, this.page * this.pageSize);
    grid.innerHTML = pageItems.map(s => `
      <div class="student-card" onclick="viewStudent('${this.jsId(s.id)}')" style="cursor:pointer;">
        <img src="/assets/default-avatar.svg" alt="${this.escape(s.name)}" class="student-card-photo">
        <div class="student-card-name">${this.escape(s.name || '-')}</div>
        <small style="color: var(--text-secondary);">${this.escape(s.registration_number || '-')}</small>
        <div class="student-card-info">
          <div class="info-row"><span class="info-label">Dept</span><span class="info-value">${this.escape(s.department || '-')}</span></div>
          <div class="info-row"><span class="info-label">Year</span><span class="info-value">${this.escape(s.year ?? '-')}</span></div>
          <div class="info-row"><span class="info-label">Section</span><span class="info-value">${this.escape(s.section || '-')}</span></div>
          <div class="info-row"><span class="info-label">Attendance</span><span class="info-value">${Number(s.attendance_percent || 0)}%</span></div>
          <div class="info-row"><span class="info-label">Avg Marks</span><span class="info-value">${Number(s.avg_marks || 0)}%</span></div>
        </div>
        <button type="button" class="view-btn" style="margin-top: 0.75rem;" onclick="event.stopPropagation(); viewStudent('${this.jsId(s.id)}')" aria-label="View details for ${this.escape(s.name || 'student')}">View Details</button>
      </div>
    `).join('');
  }

  renderPagination() {
    const totalPages = Math.max(1, Math.ceil(this.filtered.length / this.pageSize));
    this.page = Math.min(Math.max(1, this.page), totalPages);

    // Append to the section, not inside #tableView: that div is the
    // horizontal-scroll wrapper (and is display:none in Cards view), so a
    // pager inside it starts off-screen on mobile and is unreachable in
    // Cards view.
    const section = document.getElementById('tableView')?.parentElement;
    let pager = document.getElementById('stuPager');
    if (!pager && section) {
      pager = document.createElement('div');
      pager.id = 'stuPager';
      pager.style.cssText = 'display:flex;align-items:center;justify-content:center;gap:0.5rem;padding:1rem;';
      section.appendChild(pager);
    }
    if (!pager) return;
    if (totalPages <= 1) { pager.innerHTML = ''; return; }

    let html = '';
    for (let i = 1; i <= totalPages; i++) {
      html += `<button type="button" class="view-btn ${i === this.page ? 'active' : ''}" data-pg="${i}" aria-label="Go to page ${i}"${i === this.page ? ' aria-current="page"' : ''}>${i}</button>`;
    }
    pager.innerHTML = html;
    pager.querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
      this.page = Number(b.dataset.pg);
      this.renderCurrentView();
      this.renderPagination();
    }));
  }

  renderAttention() {
    const list = document.getElementById('attentionList');
    if (!list) return;

    const needy = this.students.filter(s => s && (Number(s.attendance_percent || 0) < 75 || Number(s.avg_marks || 0) < 50));
    // Draw the performance chart even when nobody needs attention; returning
    // early here left it permanently blank for a class that is on track.
    this.renderPerformanceChart();
    if (!this.students.length) {
      list.innerHTML = '<div class="loading-text">No students found</div>';
      return;
    }
    if (!needy.length) {
      list.innerHTML = '<div class="loading-text">All students are on track</div>';
      return;
    }

    list.innerHTML = needy.slice(0, 8).map(s => {
      const reasons = [];
      if (Number(s.attendance_percent || 0) < 75) reasons.push(`Attendance ${Number(s.attendance_percent)}%`);
      if (Number(s.avg_marks || 0) < 50) reasons.push(`Avg marks ${Number(s.avg_marks)}%`);
      return `
        <div class="attention-item">
          <div class="attention-info">
            <div class="attention-name">${this.escape(s.name || '-')}</div>
            <div class="attention-reason">${reasons.join(' • ')}</div>
          </div>
          <div class="attention-stats">
            <button class="view-btn" onclick="viewStudent('${this.jsId(s.id)}')">View</button>
          </div>
        </div>
      `;
    }).join('');
  }

  renderPerformanceChart() {
    const ctx = document.getElementById('performanceChart');

    const buckets = { 'Excellent (85+)': 0, 'Good (70-84)': 0, 'Average (50-69)': 0, 'Poor (<50)': 0 };
    this.students.forEach(s => {
      if (!s) return;
      const marks = Number(s.avg_marks || 0);
      if (marks >= 85) buckets['Excellent (85+)']++;
      else if (marks >= 70) buckets['Good (70-84)']++;
      else if (marks >= 50) buckets['Average (50-69)']++;
      else buckets['Poor (<50)']++;
    });

    // Text alternative carrying the actual counts (canvas exposes no data
    // to assistive tech). Set before the Chart guard so the counts are
    // still announced if the Chart.js CDN failed to load.
    this.setPerfChartSummary(
      `Class performance distribution. Excellent (85+): ${buckets['Excellent (85+)']}. `
      + `Good (70-84): ${buckets['Good (70-84)']}. Average (50-69): ${buckets['Average (50-69)']}. `
      + `Poor (below 50): ${buckets['Poor (<50)']}.`
    );
    if (!ctx || typeof Chart === 'undefined') return;

    const isLight = document.body.classList.contains('light-theme');
    const tickColor = isLight ? '#1d1d20' : '#f6f3ee';
    const gridColor = isLight ? 'rgba(29, 29, 32, 0.12)' : 'rgba(255, 255, 255, 0.12)';
    const barColors = [isLight ? '#1d1d20' : '#f4f4f4', '#8a8a8a', '#4a4a4a', '#d71921'];
    if (window.__perfChart instanceof Chart) window.__perfChart.destroy();
    window.__perfChart = new Chart(ctx.getContext('2d'), {
      type: 'bar',
      data: {
        labels: Object.keys(buckets),
        datasets: [{ label: 'Students', data: Object.values(buckets), backgroundColor: barColors }]
      },
      options: {
        responsive: true,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: tickColor }, grid: { display: false } },
          y: { beginAtZero: true, ticks: { precision: 0, color: tickColor }, grid: { color: gridColor } }
        }
      }
    });
  }
}

const teacherStudentsPage = new TeacherStudentsPage();
window.TeacherStudentsPageInstance = teacherStudentsPage;
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => teacherStudentsPage.init());
} else {
  teacherStudentsPage.init();
}

function applyFilters() { teacherStudentsPage.applyLocalFilters(); }

function resetFilters() {
  ['deptFilter', 'yearFilter', 'sectionFilter'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  const search = document.getElementById('searchInput');
  if (search) search.value = '';
  teacherStudentsPage.applyLocalFilters();
}

function switchView(view) {
  const tableView = document.getElementById('tableView');
  const cardView = document.getElementById('cardView');
  if (!tableView || !cardView) return;
  teacherStudentsPage.currentView = view === 'cards' ? 'cards' : 'table';
  tableView.style.display = view === 'cards' ? 'none' : '';
  cardView.style.display = view === 'cards' ? '' : 'none';
  document.querySelectorAll('.view-toggle .view-btn[data-view]').forEach(btn => {
    const isActive = btn.dataset.view === view;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  });
  teacherStudentsPage.renderCurrentView();
}

function closeStudentModal() {
  const modal = document.getElementById('studentModal');
  if (modal) modal.style.display = 'none';
  const prev = teacherStudentsPage._lastFocused;
  if (prev && prev.isConnected && typeof prev.focus === 'function') prev.focus();
}

function viewStudent(studentId) {
  const s = teacherStudentsPage.students.find(st => String(st.id) === String(studentId));
  const modal = document.getElementById('studentModal');
  const body = document.getElementById('studentModalBody');
  if (!s || !modal || !body) return;

  body.innerHTML = `
    <div class="info-row" style="display:flex; justify-content:space-between; padding:0.5rem 0;"><strong>Name</strong><span>${teacherStudentsPage.escape(s.name || '-')}</span></div>
    <div class="info-row" style="display:flex; justify-content:space-between; padding:0.5rem 0;"><strong>Registration No</strong><span>${teacherStudentsPage.escape(s.registration_number || '-')}</span></div>
    <div class="info-row" style="display:flex; justify-content:space-between; padding:0.5rem 0;"><strong>Email</strong><span>${teacherStudentsPage.escape(s.email || '-')}</span></div>
    <div class="info-row" style="display:flex; justify-content:space-between; padding:0.5rem 0;"><strong>Department</strong><span>${teacherStudentsPage.escape(s.department || '-')}</span></div>
    <div class="info-row" style="display:flex; justify-content:space-between; padding:0.5rem 0;"><strong>Year / Section</strong><span>${teacherStudentsPage.escape(s.year ?? '-')} / ${teacherStudentsPage.escape(s.section || '-')}</span></div>
    <div class="info-row" style="display:flex; justify-content:space-between; padding:0.5rem 0;"><strong>Attendance</strong><span>${Number(s.attendance_percent || 0)}%</span></div>
    <div class="info-row" style="display:flex; justify-content:space-between; padding:0.5rem 0;"><strong>Average Marks</strong><span>${Number(s.avg_marks || 0)}%</span></div>
  `;
  modal.style.display = 'flex';
  teacherStudentsPage._lastFocused = document.activeElement;
  modal.querySelector('.modal-close')?.focus();
}

function exportToExcel() {
  if (!teacherStudentsPage.filtered.length) {
    if (window.APP && typeof APP.showToast === 'function') APP.showToast('No students to export', 'error');
    return;
  }
  const rows = [['ID', 'Registration No', 'Name', 'Email', 'Department', 'Year', 'Section', 'Attendance %', 'Avg Marks %']].concat(
    teacherStudentsPage.filtered.map(s => [
      s.id, s.registration_number || '', s.name || '', s.email || '',
      s.department || '', s.year ?? '', s.section || '',
      Number(s.attendance_percent || 0), Number(s.avg_marks || 0)
    ])
  );
  const csv = rows.map(row => row.map(cell => {
    let val = String(cell ?? '');
    // Student names and emails are user-supplied: a leading = + - @ would run as a
    // formula when the file is opened in Excel / Sheets, including after
    // leading whitespace. (Numbers are left alone.)
    if (typeof cell === 'string' && /^\s*[=+\-@]/.test(val)) val = "'" + val;
    return /[",\n\r]/.test(val) ? '"' + val.replace(/"/g, '""') + '"' : val;
  }).join(',')).join('\n');
  const blob = new Blob(["\ufeff" + csv], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `my-students-${new Date().toISOString().split('T')[0]}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(link.href);
}
