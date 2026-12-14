// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('admin')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires admin role');
  }
})();

console.log('Admin Approvals Page Loaded');

document.addEventListener('DOMContentLoaded', () => {
    loadApprovals();
    loadRecentApprovals();
});

// Ids with an approve/reject request already in flight. Disabling the row's
// buttons stops a second click in practice; this set also stops a duplicate
// invocation (keyboard repeat, programmatic call, restored row) from posting
// the same review twice while the first request is still running.
const approvalReviewInFlight = new Set();
let activeApprovalFilter = 'all';

async function loadApprovals() {
    const tbody = document.getElementById('approvalsTableBody');
    if (!tbody) return;
    tbody.innerHTML = '<tr><td colspan="7" class="loading-text">Loading approval queue...</td></tr>';
    let items;
    try {
        const res = await APP.API.get('/admin/approvals');
        items = Array.isArray(res?.data) ? res.data : [];
    } catch (err) {
        console.error('Error loading approvals:', err);
        updateQueueStats(null);
        tbody.innerHTML = `
            <tr><td colspan="7" class="loading-text">
                Failed to load approval queue${err?.message ? `: ${escapeHtml(err.message)}` : ''}
                <button type="button" class="btn btn-secondary btn-sm" onclick="loadApprovals()" style="margin-left: 0.75rem;">Retry</button>
            </td></tr>`;
        return;
    }

    updateQueueStats(items);

    if (!items.length) {
        tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; padding: 2rem; font-family: \'IBM Plex Mono\', ui-monospace, monospace; letter-spacing: 0.08em;">NO PENDING ITEMS</td></tr>';
        return;
    }

    const typeClasses = { note: 'primary', notes: 'primary', assignment: 'warning', assignments: 'warning', pyq: 'success', event: 'info', events: 'info', announcement: 'info', announcements: 'info' };
    tbody.innerHTML = items.map(item => {
        const itemType = item.category || item.type || 'file';
        // hasOwnProperty: a category like "toString"/"constructor" must fall
        // back to a whitelisted class, not interpolate a built-in's text.
        const typeClass = Object.prototype.hasOwnProperty.call(typeClasses, itemType) ? typeClasses[itemType] : 'primary';
        const priority = item.priority ? String(item.priority) : '';
        const priorityClass = priority === 'High' ? 'danger' : (priority === 'Medium' ? 'warning' : 'success');
        // /admin/approvals returns raw file records: the name is original_name
        // (there is no title/file_name/name on a files row).
        const displayTitle = escapeHtml(item.title || item.original_name || item.file_name || item.name || 'Untitled');
        const created = item.created_at ? new Date(item.created_at) : null;
        const dateText = created && !Number.isNaN(created.getTime()) ? created.toLocaleDateString() : '--';
        return `
        <tr data-id="${escapeHtml(String(item.id))}" data-type="${escapeHtml(itemType)}">
            <td><span class="badge ${typeClass}">${escapeHtml(itemType)}</span></td>
            <td>${displayTitle}</td>
            <td>${escapeHtml(item.uploaded_by_name || item.uploaded_by || 'Unknown')}</td>
            <td>${escapeHtml(item.department || '--')}</td>
            <td>${escapeHtml(dateText)}</td>
            <td>${priority ? `<span class="badge ${priorityClass}">${escapeHtml(priority)}</span>` : '--'}</td>
            <td class="action-btns">
                <button type="button" class="btn btn-success btn-sm" aria-label="Approve ${displayTitle}" onclick="approveApproval('${jsId(item.id)}')">✓ Approve</button>
                <button type="button" class="btn btn-danger btn-sm" aria-label="Reject ${displayTitle}" onclick="rejectApproval('${jsId(item.id)}')">✗ Reject</button>
                <a href="/api/files/download/${encodeURIComponent(String(item.id))}" target="_blank" rel="noopener" class="btn btn-secondary btn-sm" aria-label="Download ${displayTitle} for review">Download</a>
            </td>
        </tr>
    `}).join('');
    // A reload (initial load, retry, post-review refresh) must re-apply the
    // tab the admin is on instead of silently showing every category.
    filterApprovals(activeApprovalFilter);
}

function setTextById(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
}

// Header count + the two pending stats, from the same payload as the table.
// items === null is the load-error state: count clears, stats return to "--"
// rather than keeping stale numbers from a previous successful load.
function updateQueueStats(items) {
    if (!Array.isArray(items)) {
        setTextById('approvalCount', '');
        setTextById('pendingNotes', '--');
        setTextById('pendingAssignments', '--');
        return;
    }
    setTextById('approvalCount', String(items.length));
    const countFor = (filter) => {
        const categories = APPROVAL_TAB_CATEGORIES[filter] || [];
        return items.filter((item) => categories.includes(String(item.category || item.type || 'file'))).length;
    };
    setTextById('pendingNotes', String(countFor('notes')));
    setTextById('pendingAssignments', String(countFor('assignments')));
}

function approveApproval(id) {
    return reviewApproval(id, 'approve');
}

function rejectApproval(id) {
    return reviewApproval(id, 'reject');
}

async function reviewApproval(id, action) {
    const key = String(id ?? '');
    if (!key || approvalReviewInFlight.has(key)) return;
    approvalReviewInFlight.add(key);
    const isApprove = action === 'approve';
    // Match on the decoded data-id value instead of building a selector
    // string: no escaping layer (CSS.escape or otherwise) can mis-match.
    const row = Array.from(document.querySelectorAll('#approvalsTableBody tr[data-id]')).find((candidate) => candidate.dataset.id === key) || null;
    const rollbackHtml = row ? row.outerHTML : null;
    const hadFocus = Boolean(row && document.activeElement && row.contains(document.activeElement));
    if (row) {
        row.style.opacity = '0.45';
        row.querySelectorAll('button').forEach(b => b.disabled = true);
    }
    try {
        await APP.API.post(isApprove ? `/files/approve/${encodeURIComponent(key)}` : `/admin/approvals/${encodeURIComponent(key)}/reject`, {});
        if (typeof showToast === 'function') showToast(isApprove ? 'Item approved' : 'Item rejected', 'success');
        else if (window.Toast?.show) window.Toast.show({ type: 'success', message: isApprove ? 'Item approved' : 'Item rejected' });
        // Server truth, not optimistic bookkeeping: the reloaded queue resets
        // the row, header count, stats and active filter from /admin/approvals.
        // A refresh failure must not be reported as a failed review (the
        // review already succeeded server-side), and loadApprovals renders
        // its own error+Retry state for API failures.
        try {
            await loadApprovals();
            if (isApprove) await loadRecentApprovals();
        } catch (refreshErr) {
            console.error('Queue refresh after review failed:', refreshErr);
        }
    } catch (err) {
        console.error(isApprove ? 'Approve failed:' : 'Reject failed:', err);
        if (typeof showToast === 'function') showToast(`${isApprove ? 'Approve' : 'Reject'} failed: ${err.message || 'request failed'}`, 'error');
        else if (window.Toast?.show) window.Toast.show({ type: 'error', message: `${isApprove ? 'Approve' : 'Reject'} failed: ${err.message || 'request failed'}` });
        if (err?.status === 404) {
            // Already gone server-side (decided elsewhere): resync instead of
            // restoring a stale row that can only fail again.
            try { await loadApprovals(); } catch (refreshErr) { console.error('Queue refresh after 404 failed:', refreshErr); }
        } else if (rollbackHtml && row) {
            row.outerHTML = rollbackHtml;
        }
    } finally {
        approvalReviewInFlight.delete(key);
        // The clicked button was disabled and then removed/replaced; without
        // this, keyboard focus falls to <body> after every review.
        if (hadFocus) {
            const heading = document.getElementById('approvalsHeading');
            if (heading) heading.focus({ preventScroll: false });
        }
    }
}

// Kept for compatibility: the count is normally re-set from the loaded queue
// (updateQueueStats). If the badge has no number yet, derive it from the rows.
function updateApprovalCount(delta) {
    const badge = document.getElementById('approvalCount');
    if (!badge) return;
    const current = parseInt(badge.textContent, 10);
    if (!isNaN(current)) { badge.textContent = Math.max(0, current + delta); return; }
    const tbody = document.getElementById('approvalsTableBody');
    badge.textContent = tbody ? String(tbody.querySelectorAll('tr[data-id]').length) : '';
}

// "Recently Approved" + "Approved Today" from the audit log: approving a file
// writes an action=file_approve entry whose summary is the file's name
// (server/routes/file.routes.js), and the log endpoint returns newest first
// with pagination.total. A bare from=<date> is that IST day server-side.
async function loadRecentApprovals() {
    const container = document.getElementById('recentlyApproved');
    if (container) {
        try {
            const res = await APP.API.get('/admin/activity-log?action=file_approve&limit=5');
            const entries = Array.isArray(res?.data) ? res.data : [];
            container.innerHTML = entries.length ? entries.map(entry => {
                const title = entry.summary || entry.entity_id || 'File';
                const actor = entry.user_name || entry.actor_name || entry.user_id || 'Admin';
                const when = entry.created_at || entry.timestamp ? new Date(entry.created_at || entry.timestamp) : null;
                const whenText = when && !Number.isNaN(when.getTime()) ? when.toLocaleString() : '';
                const meta = [actor, whenText].filter(Boolean).join(' · ');
                return `<div class="approved-item"><div class="approved-content"><div class="approved-title">${escapeHtml(title)}</div>${meta ? `<div class="approved-meta">${escapeHtml(meta)}</div>` : ''}</div><span class="approved-badge">Approved</span></div>`;
            }).join('') : '<div class="loading-text">No recent approvals</div>';
        } catch (err) {
            console.error('Error loading recent approvals:', err);
            container.innerHTML = '<div class="loading-text">Recent approvals unavailable — could not reach the server</div>';
        }
    }
    const todayEl = document.getElementById('approvedToday');
    if (todayEl) {
        try {
            const res = await APP.API.get(`/admin/activity-log?action=file_approve&from=${encodeURIComponent(istToday())}&limit=1`);
            const total = Number(res?.pagination?.total);
            todayEl.textContent = Number.isFinite(total) && total >= 0 ? String(total) : '--';
        } catch (err) {
            console.error('Error loading approved today:', err);
            todayEl.textContent = '--';
        }
    }
}

function istToday() {
    const localFallback = () => {
        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    };
    try {
        const formatted = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
        return /^\d{4}-\d{2}-\d{2}$/.test(formatted) ? formatted : localFallback();
    } catch (_) {
        return localFallback();
    }
}

// File records carry `category`, so tabs map to category values. The queue
// only holds files: teacher uploads use lecture/tutorial/lab/reference/
// presentation/book (the same set server/services/file-notes.service.js
// publishes as notes on approval) and student submissions use assignment;
// note/notes are legacy values. Events/announcements are separate
// collections, so those tabs only match a file literally categorised as such.
const APPROVAL_TAB_CATEGORIES = {
    all: null,
    notes: ['note', 'notes', 'lecture', 'tutorial', 'lab', 'reference', 'presentation', 'book'],
    assignments: ['assignment', 'assignments'],
    events: ['event', 'events'],
    announcements: ['announcement', 'announcements']
};

function filterApprovals(filter) {
    const requested = String(filter || 'all');
    const normalized = Object.prototype.hasOwnProperty.call(APPROVAL_TAB_CATEGORIES, requested) ? requested : 'all';
    activeApprovalFilter = normalized;
    const categories = APPROVAL_TAB_CATEGORIES[normalized];
    document.querySelectorAll('.filter-btn[data-filter]').forEach(btn => {
        const isActive = btn.dataset.filter === normalized;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-pressed', String(isActive));
    });
    const tbody = document.getElementById('approvalsTableBody');
    if (!tbody) return;
    const rows = tbody.querySelectorAll('tr[data-id]');
    let visibleCount = 0;
    rows.forEach(row => {
        const visible = !categories || categories.includes(row.dataset.type);
        row.style.display = visible ? '' : 'none';
        if (visible) visibleCount += 1;
    });
    // A tab with no matching pending files used to leave a blank table body.
    const existingEmpty = tbody.querySelector('tr[data-filter-empty]');
    if (rows.length && !visibleCount) {
        if (!existingEmpty) {
            const emptyRow = document.createElement('tr');
            emptyRow.setAttribute('data-filter-empty', '');
            const cell = document.createElement('td');
            cell.colSpan = 7;
            cell.className = 'loading-text';
            cell.textContent = 'No pending items match this filter.';
            emptyRow.appendChild(cell);
            tbody.appendChild(emptyRow);
        }
    } else if (existingEmpty) {
        existingEmpty.remove();
    }
}

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str == null ? '' : String(str);
    // innerHTML does not escape quotes, and this is used inside attribute values.
    return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// For onclick="fn('${...}')" contexts: escapeHtml's &#39; is decoded back to a
// quote by the HTML parser before the JS runs, so it cannot protect a JS string
// literal. Escape for the JS string first, then the attribute.
function jsId(value) {
    return String(value ?? '').replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}
