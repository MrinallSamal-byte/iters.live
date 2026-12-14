// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('admin')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires admin role');
  }
})();

// Admin Announcements Page - Enhanced
(function() {
  'use strict';

  let announcements = [];
  let filteredAnnouncements = [];
  let currentView = 'grid';
  let editingId = null;
  let editingStatus = null;
  let lastFocusedElement = null;

  const elements = {
    list: document.getElementById('annList'),
    empty: document.getElementById('annEmpty'),
    search: document.getElementById('annSearch'),
    filterPriority: document.getElementById('filterPriority'),
    filterAudience: document.getElementById('filterAudience'),
    filterStatus: document.getElementById('filterStatus'),
    resetFilters: document.getElementById('resetFilters'),
    newBtn: document.getElementById('newAnnBtn'),
    modal: document.getElementById('announcementModal'),
    form: document.getElementById('announcementForm'),
    annCount: document.getElementById('annCount'),
    totalAnnouncements: document.getElementById('totalAnnouncements'),
    activeAnnouncements: document.getElementById('activeAnnouncements'),
    urgentAnnouncements: document.getElementById('urgentAnnouncements'),
    thisMonthAnnouncements: document.getElementById('thisMonthAnnouncements'),
  };

  document.addEventListener('DOMContentLoaded', () => {
    loadAnnouncements();
    bindEvents();
    initializeViewToggle();
  });

  async function loadAnnouncements() {
    if (elements.list) {
      elements.list.style.display = 'block';
      if (elements.empty) elements.empty.style.display = 'none';
      elements.list.innerHTML = '<div class="announcement-card" role="status" style="grid-column: 1 / -1; text-align: center; padding: 2rem;">Loading...</div>';
    }
    try {
      const result = await APP.API.get('/admin/announcements');
      announcements = result.data || [];
      updateStats();
      applyFilters();
    } catch (error) {
      console.error('Error loading announcements:', error);
      announcements = [];
      updateStats();
      renderLoadError(error);
    }
  }

  function renderLoadError(error) {
    if (!elements.list) return;
    elements.list.style.display = 'block';
    if (elements.empty) elements.empty.style.display = 'none';
    elements.list.innerHTML = `
      <div class="announcement-card" style="grid-column: 1 / -1; text-align: center; padding: 2rem;">
        <p style="color: var(--color-error); margin-bottom: 1rem;">Failed to load announcements${error && error.message ? `: ${escapeHtml(error.message)}` : ''}</p>
        <button class="btn btn-primary" id="annRetryBtn">Retry</button>
      </div>
    `;
    if (elements.annCount) elements.annCount.textContent = '';
    const retryBtn = document.getElementById('annRetryBtn');
    retryBtn?.addEventListener('click', () => {
      elements.list.innerHTML = '<div class="announcement-card" role="status" style="grid-column: 1 / -1; text-align: center; padding: 2rem;">Loading...</div>';
      loadAnnouncements();
    });
    retryBtn?.focus();
  }

  function updateStats() {
    elements.totalAnnouncements.textContent = announcements.length;
    elements.activeAnnouncements.textContent = announcements.filter(a => a.status === 'active').length;
    elements.urgentAnnouncements.textContent = announcements.filter(a => a.priority === 'urgent').length;

    const thisMonth = announcements.filter(a => {
      const date = new Date(a.created_at);
      const now = new Date();
      return date.getMonth() === now.getMonth() && date.getFullYear() === now.getFullYear();
    }).length;
    elements.thisMonthAnnouncements.textContent = thisMonth;
  }

  function applyFilters() {
    const searchQuery = (elements.search?.value || '').toLowerCase();
    const priority = elements.filterPriority?.value || '';
    const audience = elements.filterAudience?.value || '';
    const status = elements.filterStatus?.value || '';

    filteredAnnouncements = announcements.filter(ann => {
      const matchesSearch = !searchQuery ||
        String(ann.title || '').toLowerCase().includes(searchQuery) ||
        String(ann.content || '').toLowerCase().includes(searchQuery);

      return matchesSearch &&
        (!priority || ann.priority === priority) &&
        (!audience || ann.target_audience === audience) &&
        (!status || ann.status === status);
    });

    renderAnnouncements();
  }

  function renderAnnouncements() {
    if (!elements.list) return;

    if (elements.annCount) {
      elements.annCount.textContent = filteredAnnouncements.length ? `(${filteredAnnouncements.length})` : '';
    }
    elements.list.classList.toggle('list-view', currentView !== 'grid');

    if (filteredAnnouncements.length === 0) {
      elements.list.style.display = 'none';
      elements.empty.style.display = 'flex';
      const label = elements.empty.querySelector('.empty-state-label');
      const hint = elements.empty.querySelector('.empty-state-hint');
      const createBtn = elements.empty.querySelector('.btn');
      if (announcements.length > 0) {
        if (label) label.textContent = '# no announcements match your filters';
        if (hint) hint.textContent = 'Try adjusting your search or filters.';
        if (createBtn) createBtn.style.display = 'none';
      } else {
        if (label) label.textContent = '# no announcements found';
        if (hint) hint.textContent = 'Create your first announcement to get started';
        if (createBtn) createBtn.style.display = '';
      }
      return;
    }

    elements.list.style.display = currentView === 'grid' ? 'grid' : 'flex';
    elements.empty.style.display = 'none';

    const sorted = [...filteredAnnouncements].sort((a, b) => {
      if (a.pinned && !b.pinned) return -1;
      if (!a.pinned && b.pinned) return 1;
      return new Date(b.created_at) - new Date(a.created_at);
    });

    elements.list.innerHTML = sorted.map(ann => createAnnouncementCard(ann)).join('');
  }

  function createAnnouncementCard(ann) {
    // Priority lands in a class attribute: escaping prevents quote breakout
    // but not extra class tokens (spaces), so whitelist the server enum
    // (admin.routes / mobile-parity: urgent|normal|info) for the class only.
    const priorityClass = ['urgent', 'normal', 'info'].includes(ann.priority) ? ann.priority : 'normal';
    const date = new Date(ann.created_at);
    const dateStr = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const timeStr = date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });

    return `
      <div class="announcement-card" data-priority="${escapeHtml(String(ann.priority || ''))}" data-id="${escapeHtml(String(ann.id ?? ''))}">
        ${ann.pinned ? '<div class="pinned-badge">Pinned</div>' : ''}

        <h3 class="announcement-title">${escapeHtml(ann.title)}</h3>

        <div class="announcement-meta">
          <span class="announcement-meta-item">${dateStr}</span>
          <span class="announcement-meta-item">${timeStr}</span>
          <span class="announcement-meta-item">${escapeHtml(ann.created_by || 'Admin')}</span>
        </div>

        <p class="announcement-content">${escapeHtml(ann.content)}</p>

        <div class="announcement-badges">
          <span class="priority-badge ${priorityClass}">${escapeHtml(String(ann.priority || ''))}</span>
          <span class="audience-badge">${escapeHtml(formatAudience(ann))}</span>
        </div>

        <div class="announcement-actions">
          <button type="button" class="btn btn-sm btn-primary" data-action="edit" data-id="${escapeHtml(String(ann.id ?? ''))}">Edit</button>
          <button type="button" class="btn btn-sm btn-danger" data-action="delete" data-id="${escapeHtml(String(ann.id ?? ''))}">Delete</button>
        </div>
      </div>
    `;
  }

  function formatAudience(ann) {
    if (ann.target_audience === 'department' && ann.department) {
      return `${ann.department} Dept`;
    }
    const audience = String(ann.target_audience || 'all');
    return audience.charAt(0).toUpperCase() + audience.slice(1);
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str ?? '';
    // innerHTML does not escape quotes; this is also used inside attribute values.
    return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // Card Edit/Delete buttons use data-action/data-id + delegation (bindEvents),
  // so no user-controlled id is ever interpolated into an inline JS handler.

  function notify(message, type) {
    if (typeof showToast === 'function') showToast(message, type);
    else if (window.Toast?.show) window.Toast.show({ type, message });
  }

  function bindEvents() {
    elements.search?.addEventListener('input', debounce(applyFilters, 300));
    elements.filterPriority?.addEventListener('change', applyFilters);
    elements.filterAudience?.addEventListener('change', applyFilters);
    elements.filterStatus?.addEventListener('change', applyFilters);
    elements.resetFilters?.addEventListener('click', resetFilters);
    elements.newBtn?.addEventListener('click', openNewAnnouncementModal);
    elements.form?.addEventListener('submit', handleFormSubmit);
    elements.modal?.addEventListener('click', (e) => {
      if (e.target === elements.modal) window.closeAnnouncementModal();
    });
    elements.list?.addEventListener('click', (e) => {
      const btn = e.target.closest?.('[data-action]');
      if (!btn || !elements.list.contains(btn)) return;
      const id = btn.dataset.id || '';
      if (btn.dataset.action === 'edit') window.editAnnouncement(id);
      else if (btn.dataset.action === 'delete') window.deleteAnnouncement(id, btn);
    });
    document.addEventListener('keydown', (e) => {
      if (!elements.modal?.classList.contains('active')) return;
      if (e.key === 'Escape') {
        window.closeAnnouncementModal();
        return;
      }
      if (e.key !== 'Tab') return;
      const focusables = [...elements.modal.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href]')]
        .filter(el => el.getClientRects().length);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });
  }

  function debounce(func, wait) {
    let timeout;
    return function(...args) {
      clearTimeout(timeout);
      timeout = setTimeout(() => func.apply(this, args), wait);
    };
  }

  function resetFilters() {
    if (elements.search) elements.search.value = '';
    if (elements.filterPriority) elements.filterPriority.value = '';
    if (elements.filterAudience) elements.filterAudience.value = '';
    if (elements.filterStatus) elements.filterStatus.value = '';
    applyFilters();
  }

  function initializeViewToggle() {
    const viewButtons = document.querySelectorAll('.view-btn');
    viewButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        viewButtons.forEach(b => {
          b.classList.toggle('active', b === btn);
          b.setAttribute('aria-pressed', String(b === btn));
        });
        currentView = btn.dataset.view;
        renderAnnouncements();
      });
    });
  }

  function openModal() {
    lastFocusedElement = document.activeElement;
    elements.modal.classList.add('active');
    document.getElementById('annTitle')?.focus();
  }

  function openNewAnnouncementModal() {
    editingId = null;
    editingStatus = null;
    document.getElementById('modalTitleText').textContent = 'Create New Announcement';
    elements.form.reset();
    const idInput = document.getElementById('annId');
    if (idInput) idInput.value = '';
    // form.reset() does not undo a previous department edit's required/hidden state.
    window.toggleDepartmentField();
    openModal();
  }

  window.closeAnnouncementModal = function() {
    editingId = null;
    editingStatus = null;
    elements.modal.classList.remove('active');
    const target = lastFocusedElement;
    lastFocusedElement = null;
    if (target && target.isConnected && typeof target.focus === 'function') target.focus();
  };

  window.toggleDepartmentField = function() {
    const audience = document.getElementById('annAudience').value;
    const deptRow = document.getElementById('departmentRow');
    const deptSelect = document.getElementById('annDepartment');

    if (audience === 'department') {
      deptRow.style.display = 'flex';
      deptSelect.required = true;
    } else {
      deptRow.style.display = 'none';
      deptSelect.required = false;
    }
  };

  async function handleFormSubmit(e) {
    e.preventDefault();

    const title = document.getElementById('annTitle').value.trim();
    const content = document.getElementById('annContent').value.trim();
    const audience = document.getElementById('annAudience').value;
    const department = document.getElementById('annDepartment').value || null;
    const startDate = document.getElementById('annStartDate')?.value || '';
    const endDate = document.getElementById('annEndDate')?.value || '';

    // Native `required` accepts whitespace-only values, and POST /admin/announcements
    // does not re-validate, so trimmed emptiness must be rejected here.
    if (!title) {
      notify('Title is required.', 'error');
      document.getElementById('annTitle')?.focus();
      return;
    }
    if (!content) {
      notify('Content is required.', 'error');
      document.getElementById('annContent')?.focus();
      return;
    }
    if (audience === 'department' && !department) {
      notify('Select a department for this announcement.', 'error');
      document.getElementById('annDepartment')?.focus();
      return;
    }
    if (startDate && endDate && endDate < startDate) {
      notify('End date must be on or after start date.', 'error');
      document.getElementById('annEndDate')?.focus();
      return;
    }

    const submitBtn = elements.form.querySelector('[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;

    const payload = {
      title,
      content,
      priority: document.getElementById('annPriority').value,
      target_audience: audience,
      department,
      start_date: startDate || null,
      end_date: endDate || null,
      pinned: document.getElementById('annPinned')?.checked || false,
      // Editing must not silently resurrect an archived announcement.
      status: editingId ? (editingStatus || 'active') : 'active'
    };

    try {
      if (editingId) {
        await APP.API.put(`/admin/announcements/${encodeURIComponent(editingId)}`, payload);
        notify('Announcement updated successfully!', 'success');
      } else {
        await APP.API.post('/admin/announcements', payload);
        notify('Announcement published successfully!', 'success');
      }
      editingId = null;
      window.closeAnnouncementModal();
      await loadAnnouncements();
    } catch (error) {
      console.error('Error saving announcement:', error);
      notify(`Failed to save announcement: ${error.message || 'request failed'}`, 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  // input[type=date] only accepts YYYY-MM-DD; records may carry ISO datetimes.
  function toDateInputValue(value) {
    if (value == null) return '';
    const str = String(value).trim();
    const match = str.match(/^\d{4}-\d{2}-\d{2}/);
    if (match) return match[0];
    const date = new Date(str);
    return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '';
  }

  window.editAnnouncement = function(id) {
    const ann = announcements.find(a => String(a.id) === String(id));
    if (!ann) return;

    editingId = String(id);
    editingStatus = ann.status || 'active';
    document.getElementById('modalTitleText').textContent = 'Edit Announcement';
    const idInput = document.getElementById('annId');
    if (idInput) idInput.value = String(id);
    document.getElementById('annTitle').value = ann.title || '';
    document.getElementById('annContent').value = ann.content || '';
    document.getElementById('annPriority').value = ann.priority || 'normal';
    document.getElementById('annAudience').value = ann.target_audience || 'all';
    const deptSelect = document.getElementById('annDepartment');
    if (deptSelect) deptSelect.value = ann.department || ann.target_department || '';
    const pinnedInput = document.getElementById('annPinned');
    if (pinnedInput) pinnedInput.checked = Boolean(ann.pinned);
    // Populate scheduling dates so editing (e.g. a title-only change) does not
    // submit empty inputs, which handleFormSubmit sends as nulls — and the
    // server PUT treats a present-key null as "clear the date", silently
    // unscheduling the announcement. end_date falls back to expires_at,
    // mirroring toAnnouncementItem on the server. Explicit '' when unset
    // also prevents stale dates from a previous edit leaking in.
    const startDateInput = document.getElementById('annStartDate');
    if (startDateInput) startDateInput.value = toDateInputValue(ann.start_date);
    const endDateInput = document.getElementById('annEndDate');
    if (endDateInput) endDateInput.value = toDateInputValue(ann.end_date || ann.expires_at);
    window.toggleDepartmentField();
    openModal();
  };

  window.deleteAnnouncement = async function(id, btn) {
    if (!btn || !btn.dataset) return;
    if (!btn.dataset.confirming) {
      btn.dataset.confirming = 'true';
      btn.textContent = 'Click again to confirm';
      setTimeout(() => {
        if (btn.isConnected && btn.dataset.confirming) {
          delete btn.dataset.confirming;
          btn.textContent = 'Delete';
        }
      }, 4000);
      return;
    }

    delete btn.dataset.confirming;
    btn.disabled = true;
    btn.textContent = 'Deleting…';
    try {
      await APP.API.delete(`/admin/announcements/${encodeURIComponent(id)}`);
      announcements = announcements.filter(a => String(a.id) !== String(id));
      updateStats();
      applyFilters();
      notify('Announcement deleted successfully!', 'success');
    } catch (error) {
      console.error('Error deleting announcement:', error);
      notify(`Failed to delete announcement: ${error.message || 'request failed'}`, 'error');
      if (btn.isConnected) {
        btn.disabled = false;
        btn.textContent = 'Delete';
      }
    }
  };

  window.exportAnnouncements = function() {
    if (!announcements.length) {
      notify('No announcements to export', 'warning');
      return;
    }
    const rows = [['ID', 'Title', 'Content', 'Priority', 'Audience', 'Department', 'Status', 'Pinned', 'Created By', 'Created At']]
      .concat(announcements.map(a => [
        a.id, a.title, a.content, a.priority, a.target_audience,
        a.department || '', a.status || '', a.pinned ? 'yes' : 'no',
        a.created_by || '', a.created_at || ''
      ]));
    const csv = rows.map(row => row.map(cell => {
      const raw = String(cell ?? '');
      const val = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
      return /[",\n]/.test(val) ? '"' + val.replace(/"/g, '""') + '"' : val;
    }).join(',')).join('\n');
    const blob = new Blob(["\ufeff" + csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `announcements-${new Date().toISOString().split('T')[0]}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(link.href);
    notify('Announcements exported to CSV', 'success');
  };

})();
