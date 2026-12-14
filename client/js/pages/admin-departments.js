// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('admin')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires admin role');
  }
})();

(function () {
  'use strict';
  const bodyEl = document.getElementById('deptTableBody');
  const cardsEl = document.getElementById('deptCards');
  const tableEl = document.getElementById('deptTable');
  const emptyEl = document.getElementById('deptEmpty');
  const searchEl = document.getElementById('deptSearch');
  const sortEl = document.getElementById('sortBy');
  const countEl = document.getElementById('deptCount');

  // The API is read-only: GET /api/admin/departments derives departments from
  // users.department. There is no POST/PUT/DELETE departments endpoint, so this
  // page offers no create/edit/delete actions.
  let allItems = null;
  let loadState = 'idle'; // idle | loading | ready | error
  let currentView = 'cards';

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  function teacherOf(d) {
    // The server returns `hod` as the first teacher it encounters for the
    // department, not a designated head of department.
    return d.hod || '';
  }

  function row(d) {
    return `<tr>
      <td>${escapeHtml(d.code)}</td>
      <td>${escapeHtml(d.name)}</td>
      <td>${escapeHtml(teacherOf(d) || '-')}</td>
      <td>${num(d.total_students)}</td>
      <td>${num(d.total_teachers)}</td>
    </tr>`;
  }

  function card(d) {
    return `<article class="department-card">
      <span class="department-code">${escapeHtml(d.code)}</span>
      <div class="department-name">${escapeHtml(d.name)}</div>
      <div class="department-hod">First listed teacher: ${escapeHtml(teacherOf(d) || '-')}</div>
      <div class="department-stats">
        <div><div class="department-stat-value">${num(d.total_students)}</div><div class="department-stat-label">Students</div></div>
        <div><div class="department-stat-value">${num(d.total_teachers)}</div><div class="department-stat-label">Faculty</div></div>
      </div>
    </article>`;
  }

  function setStat(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  function updateStats(items) {
    // Totals come from the unfiltered collection so searching does not distort them.
    setStat('totalDepartments', items.length);
    setStat('totalStudents', items.reduce((sum, d) => sum + num(d.total_students), 0));
    setStat('totalTeachers', items.reduce((sum, d) => sum + num(d.total_teachers), 0));
  }

  function resetStats() {
    setStat('totalDepartments', '--');
    setStat('totalStudents', '--');
    setStat('totalTeachers', '--');
    if (countEl) countEl.textContent = '';
  }

  function retryButton() {
    return '<button type="button" class="btn btn-secondary dept-retry">Retry</button>';
  }

  function renderError() {
    loadState = 'error';
    resetStats();
    if (bodyEl) {
      bodyEl.innerHTML = `<tr><td colspan="5" style="text-align:center; padding: 2rem;">Departments unavailable — could not reach the server.<br>${retryButton()}</td></tr>`;
    }
    if (cardsEl) {
      cardsEl.innerHTML = `<div><p class="empty-state-hint">Departments unavailable — could not reach the server.</p>${retryButton()}</div>`;
    }
    applyView();
  }

  function filteredItems() {
    if (!allItems) return [];
    const q = searchEl?.value?.trim()?.toLowerCase();
    const filtered = q
      ? allItems.filter(d => `${d.code || ''} ${d.name || ''} ${teacherOf(d)}`.toLowerCase().includes(q))
      : allItems.slice();
    const key = sortEl?.value || 'name';
    const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''));
    if (key === 'students') filtered.sort((a, b) => num(b.total_students) - num(a.total_students) || byName(a, b));
    else if (key === 'teachers') filtered.sort((a, b) => num(b.total_teachers) - num(a.total_teachers) || byName(a, b));
    else filtered.sort(byName);
    return filtered;
  }

  function applyView() {
    const showEmpty = loadState === 'ready' && Array.isArray(allItems) && allItems.length === 0;
    if (emptyEl) emptyEl.style.display = showEmpty ? '' : 'none';
    if (cardsEl) cardsEl.style.display = !showEmpty && currentView === 'cards' ? '' : 'none';
    if (tableEl) tableEl.style.display = !showEmpty && currentView === 'table' ? '' : 'none';
  }

  function renderFiltered() {
    if (loadState !== 'ready' || !allItems) return;
    const items = filteredItems();

    if (countEl) {
      countEl.textContent = items.length === allItems.length
        ? `${allItems.length} department${allItems.length === 1 ? '' : 's'}`
        : `${items.length} of ${allItems.length}`;
    }

    if (bodyEl) {
      bodyEl.innerHTML = items.length
        ? items.map(row).join('')
        : `<tr><td colspan="5" style="text-align:center; padding: 2rem;">${allItems.length ? 'No departments match the current filter.' : 'No departments yet.'}</td></tr>`;
    }
    if (cardsEl) {
      cardsEl.innerHTML = items.length
        ? items.map(card).join('')
        : `<p class="empty-state-hint">${allItems.length ? 'No departments match the current filter.' : 'No departments yet.'}</p>`;
    }
    updateStats(allItems);
    applyView();
  }

  async function fetchDepartments() {
    const res = await fetch('/api/admin/departments', {
      headers: { Authorization: `Bearer ${APP.Storage.get('accessToken') || ''}` }
    }).then(r => (r.ok ? r.json() : null));
    if (!res || !res.success || !Array.isArray(res.data)) return null;
    return res.data;
  }

  async function load() {
    if (loadState === 'loading') return;
    loadState = 'loading';
    let items = null;
    try {
      items = await fetchDepartments();
    } catch (err) {
      console.error('Departments load failed', err);
      items = null;
    }
    if (!items) {
      renderError();
      return;
    }
    allItems = items;
    loadState = 'ready';
    renderFiltered();
  }

  function notifyDept(message, type) {
    if (window.Toast?.[type]) window.Toast[type](message);
    else if (window.Toast?.show) window.Toast.show({ type, message });
    else if (window.APP?.showToast) window.APP.showToast(message, type);
    else console.warn(message);
  }

  function csvCell(cell) {
    const raw = String(cell ?? '');
    // Prefix formula-like cells (allowing leading whitespace) so a department
    // name or code cannot inject a formula into an exported spreadsheet.
    const val = /^[ \t\r\n]*[=+\-@]/.test(raw) ? `'${raw}` : raw;
    return /[",\n\r]/.test(val) ? '"' + val.replace(/"/g, '""') + '"' : val;
  }

  window.exportDepartments = async function () {
    let items = loadState === 'ready' ? allItems : null;
    if (!items) {
      try {
        items = await fetchDepartments();
      } catch (err) {
        console.error('Export departments failed', err);
      }
      if (!items) {
        notifyDept('Could not export departments — the server could not be reached.', 'error');
        return;
      }
    }
    if (!items.length) { notifyDept('No departments available to export', 'warning'); return; }
    const rows = [['Code', 'Name', 'First listed teacher', 'Students', 'Faculty']].concat(
      items.map(d => [d.code, d.name, teacherOf(d), num(d.total_students), num(d.total_teachers)])
    );
    const csv = rows.map(r => r.map(csvCell).join(',')).join('\n');
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `departments-${new Date().toISOString().split('T')[0]}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(link.href);
    notifyDept('Departments exported to CSV', 'success');
  };

  function debounce(fn, ms) {
    let t;
    return (...a) => { clearTimeout(t); t = setTimeout(() => fn.apply(this, a), ms); };
  }

  document.addEventListener('DOMContentLoaded', () => {
    load();

    searchEl?.addEventListener('input', debounce(renderFiltered, 250));
    sortEl?.addEventListener('change', renderFiltered);

    document.getElementById('resetFilters')?.addEventListener('click', () => {
      if (searchEl) searchEl.value = '';
      if (sortEl) sortEl.value = 'name';
      renderFiltered();
    });

    document.querySelectorAll('.view-toggle .view-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        currentView = btn.dataset.view === 'table' ? 'table' : 'cards';
        document.querySelectorAll('.view-toggle .view-btn').forEach(b => {
          const active = b === btn;
          b.classList.toggle('active', active);
          b.setAttribute('aria-pressed', String(active));
        });
        applyView();
      });
    });

    [bodyEl, cardsEl].forEach(container => {
      container?.addEventListener('click', (e) => {
        if (e.target.closest('.dept-retry')) load();
      });
    });
  });
})();
