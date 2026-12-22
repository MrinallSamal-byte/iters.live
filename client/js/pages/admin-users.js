// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('admin')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires admin role');
  }
})();

console.log('Admin Users Page Loaded');

const USERS_PAGE_SIZE = 25;
// Server-side fetch paging: GET /admin/users caps limit at 5000 and returns
// pagination.total/totalPages, so a single ?limit=5000 silently truncated
// directories past 5000. Fetch page-by-page (still one user action) up to a
// hard cap; beyond it, fail honestly instead of showing a partial list.
const USERS_FETCH_PAGE_SIZE = 500;
const USERS_FETCH_MAX_PAGES = 20; // 20 x 500 = 10000 users max
let allUsers = [];
let usersLoadFailed = false;
let usersCurrentPage = 1;
// Concurrent loadUsers() calls (initial load + a filter change, say) used to
// each fire their own GET and race to overwrite the table / error state.
// One shared in-flight fetch, plus a generation counter so invalidating the
// cache (after create / on retry) stops a stale fetch from repopulating it.
let usersFetchPromise = null;
let usersFetchGeneration = 0;
// Distinguishes "never loaded" from "loaded, zero users": without it an
// empty directory refetched on every filter/pagination interaction (and
// could flip from the empty state to the error state on a later failure).
let usersLoaded = false;
const usersToggleInFlight = new Set();

function invalidateUsersCache() {
    allUsers = [];
    usersLoaded = false;
    usersLoadFailed = false;
    usersFetchGeneration += 1;
    usersFetchPromise = null;
}

async function fetchAllUsersOnce() {
    if (usersFetchPromise) return usersFetchPromise;
    const generation = usersFetchGeneration;
    let promise;
    promise = (async () => {
        // Collect into a local array and only publish allUsers once every
        // page has arrived: a failure mid-loop must surface as an error,
        // never as a partial list presented as complete. Filtering, search,
        // sorting/paging and CSV export all keep operating client-side on
        // this complete list, exactly as before.
        const collected = [];
        const seenIds = new Set();
        let total = null;
        for (let page = 1; page <= USERS_FETCH_MAX_PAGES; page += 1) {
            const res = await APP.API.get(`/admin/users?page=${page}&limit=${USERS_FETCH_PAGE_SIZE}`);
            // Cache invalidated (create/retry) while awaiting: stop paging;
            // the newer loadUsers() call owns the next fetch and render.
            if (generation !== usersFetchGeneration) return;
            const rows = (Array.isArray(res?.data) ? res.data : []).filter((u) => u && typeof u === 'object');
            for (const user of rows) {
                // Offset paging can repeat a row if users are added/removed
                // between page fetches; an id appears at most once here.
                const key = user.id == null ? null : String(user.id);
                if (key !== null) {
                    if (seenIds.has(key)) continue;
                    seenIds.add(key);
                }
                collected.push(user);
            }
            const pagination = res?.pagination && typeof res.pagination === 'object' ? res.pagination : null;
            const reportedTotal = pagination && pagination.total != null && pagination.total !== '' && Number.isFinite(Number(pagination.total)) ? Number(pagination.total) : null;
            if (reportedTotal !== null) total = reportedTotal;
            // No pagination metadata: nothing more can be known about the
            // directory size, so this page is all there is (the real server
            // always sends pagination.total, so this is only a fallback).
            if (total === null) break;
            // Re-checked against the latest reported total each page, so a
            // directory growing/shrinking mid-loop still ends consistently.
            if (collected.length >= total) break;
            if (!rows.length) {
                throw new Error(`Incomplete user list: server reported ${total} users but only ${collected.length} could be loaded`);
            }
            if (page === USERS_FETCH_MAX_PAGES) {
                throw new Error(`Too many users to load (${total} reported; this page loads at most ${USERS_FETCH_PAGE_SIZE * USERS_FETCH_MAX_PAGES})`);
            }
        }
        if (total !== null && collected.length < total) {
            throw new Error(`Incomplete user list: server reported ${total} users but only ${collected.length} could be loaded`);
        }
        if (generation === usersFetchGeneration) {
            allUsers = collected;
            usersLoaded = true;
            usersLoadFailed = false;
        }
    })().finally(() => {
        if (usersFetchPromise === promise) usersFetchPromise = null;
    });
    usersFetchPromise = promise;
    return usersFetchPromise;
}

function onUsersFilterChange() {
    usersCurrentPage = 1;
    loadUsers();
}

document.addEventListener('DOMContentLoaded', () => {
    const search = document.getElementById('searchUsers');
    search?.addEventListener('input', debounce(() => { usersCurrentPage = 1; loadUsers(); }, 300));
    document.getElementById('addUserForm')?.addEventListener('submit', submitAddUser);
    loadUsers();
});

// The form had no handler, so submitting it reloaded the page as a GET request that
// put every field - the new user's password included - into the address bar, and
// created nobody.
async function submitAddUser(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = Object.fromEntries(new FormData(form).entries());
    const submit = form.querySelector('[type="submit"]');

    if (submit) submit.disabled = true;
    try {
        await APP.API.post('/admin/users', {
            name: String(values.name || '').trim(),
            registration_number: String(values.registration_number || '').trim(),
            email: String(values.email || '').trim(),
            role: values.role,
            department: values.department || undefined,
            password: values.password
        });
        notify('User created', 'success');
        form.reset();
        closeAddUserModal();
        // Reload the list so the new user shows up.
        usersCurrentPage = 1;
        invalidateUsersCache();
        await loadUsers();
    } catch (err) {
        notify(err?.message || 'Could not create the user', 'error');
    } finally {
        if (submit) submit.disabled = false;
    }
}

function getFilteredUsers() {
    const role = document.getElementById('filterRole')?.value || '';
    const dept = document.getElementById('filterDept')?.value || '';
    const status = document.getElementById('filterStatus')?.value || '';
    const search = (document.getElementById('searchUsers')?.value || '').toLowerCase();
    return (Array.isArray(allUsers) ? allUsers : []).filter(u => {
        if (!u || typeof u !== 'object') return false;
        if (role && u.role !== role) return false;
        if (dept && u.department !== dept) return false;
        // The Status filter was shown but never read.
        if (status === 'active' && u.is_active === false) return false;
        if (status === 'inactive' && u.is_active !== false) return false;
        if (search) {
            const haystack = `${u.name || ''} ${u.registration_number || ''} ${u.email || ''}`.toLowerCase();
            if (!haystack.includes(search)) return false;
        }
        return true;
    });
}

async function loadUsers() {
    const tbody = document.getElementById('usersTableBody');
    const count = document.getElementById('userCount');
    if (!tbody) return;

    if (usersLoadFailed) {
        renderUsersError(tbody);
        return;
    }

    if (!allUsers.length && !usersLoaded) {
        tbody.innerHTML = '<tr><td colspan="7" class="loading-text">Loading users...</td></tr>';
        const generation = usersFetchGeneration;
        try {
            await fetchAllUsersOnce();
        } catch (err) {
            if (generation !== usersFetchGeneration) return;
            console.error('Error loading users:', err);
            usersLoadFailed = true;
            renderUsersError(tbody, err);
            return;
        }
        // Superseded while awaiting (cache invalidated by a create/retry):
        // the newer loadUsers() call owns this render.
        if (generation !== usersFetchGeneration) return;
    }

    const items = getFilteredUsers();
    const totalPages = Math.max(1, Math.ceil(items.length / USERS_PAGE_SIZE));
    usersCurrentPage = Math.min(Math.max(1, usersCurrentPage), totalPages);
    const pageItems = items.slice((usersCurrentPage - 1) * USERS_PAGE_SIZE, usersCurrentPage * USERS_PAGE_SIZE);

    if (count) count.textContent = `(${items.length})`;
    renderPagination(items.length, totalPages);

    if (!pageItems.length) {
        tbody.innerHTML = '<tr><td colspan="7" class="loading-text">No users found</td></tr>';
        return;
    }

    tbody.innerHTML = pageItems.map((u, i) => {
        const idx = (usersCurrentPage - 1) * USERS_PAGE_SIZE + i;
        return `
        <tr data-user-id="${escapeHtml(String(u.id))}">
            <td>${APP.sanitize(u.registration_number || '-')}</td>
            <td>${APP.sanitize(u.name)}</td>
            <td><span class="badge ${u.role === 'admin' ? 'warning' : 'primary'}">${APP.sanitize(u.role)}</span></td>
            <td>${APP.sanitize(u.department || '--')}</td>
            <td>${APP.sanitize(u.email || '--')}</td>
            <td><span class="badge ${u.is_active ? 'success' : 'danger'}">${u.is_active ? 'Active' : 'Inactive'}</span></td>
            <td class="action-btns">
                <button class="btn btn-primary btn-sm" aria-label="Edit user ${escapeAttr(u.name || u.registration_number || u.id)}" onclick="editUser('${jsId(u.id)}', this)">Edit</button>
                <button class="btn btn-${u.is_active ? 'warning' : 'success'} btn-sm" aria-label="${u.is_active ? 'Deactivate' : 'Activate'} user ${escapeAttr(u.name || u.registration_number || u.id)}" onclick="toggleUserActive('${jsId(u.id)}', this)">${u.is_active ? 'Deactivate' : 'Activate'}</button>
            </td>
        </tr>
    `}).join('');
}

function renderUsersError(tbody, err) {
    // Drop the previous count/pagination so a failed reload never sits
    // next to numbers from an earlier successful load.
    const count = document.getElementById('userCount');
    if (count) count.textContent = '';
    const pagination = document.getElementById('usersPagination');
    if (pagination) pagination.innerHTML = '';
    tbody.innerHTML = `
        <tr><td colspan="7" class="loading-text">
            Failed to load users${err?.message ? `: ${escapeHtml(err.message)}` : ''}
            <button class="btn btn-secondary btn-sm" onclick="retryUsersLoad()" style="margin-left: 0.75rem;">Retry</button>
        </td></tr>`;
}

function retryUsersLoad() {
    const tbody = document.getElementById('usersTableBody');
    invalidateUsersCache();
    if (tbody) tbody.innerHTML = '<tr><td colspan="7" class="loading-text">Loading users...</td></tr>';
    loadUsers();
}

function renderPagination(total, totalPages) {
    let container = document.getElementById('usersPagination');
    const section = document.querySelector('#usersTableBody')?.closest('.table-responsive');
    if (!container && section) {
        container = document.createElement('div');
        container.id = 'usersPagination';
        container.style.cssText = 'display:flex;align-items:center;justify-content:center;gap:0.75rem;padding:1rem;font-family:\'Spline Sans Mono\',ui-monospace,monospace;';
        section.appendChild(container);
    }
    if (!container) return;
    if (total <= USERS_PAGE_SIZE) {
        container.innerHTML = '';
        return;
    }
    container.innerHTML = `
        <button class="btn btn-secondary btn-sm" onclick="changeUsersPage(-1)" ${usersCurrentPage <= 1 ? 'disabled' : ''}>&larr; Prev</button>
        <span>PAGE ${usersCurrentPage}/${totalPages}</span>
        <button class="btn btn-secondary btn-sm" onclick="changeUsersPage(1)" ${usersCurrentPage >= totalPages ? 'disabled' : ''}>Next &rarr;</button>
    `;
}

function changeUsersPage(delta) {
    usersCurrentPage += delta;
    loadUsers();
}

window.editUser = function(id, btn) {
    const tr = btn.closest('tr');
    const user = allUsers.find(u => String(u.id) === String(id));
    if (!tr || !user) return;
    if (tr.dataset.editing === 'true') return;
    tr.dataset.editing = 'true';

    const roles = ['student', 'teacher', 'admin'];
    tr.innerHTML = `
        <td>${APP.sanitize(user.registration_number || '-')}</td>
        <td><input type="text" class="form-input" aria-label="Name" value="${escapeAttr(user.name)}" data-field="name"></td>
        <td>
            <select class="form-select" aria-label="Role" data-field="role">
                ${roles.map(r => `<option value="${r}" ${user.role === r ? 'selected' : ''}>${r}</option>`).join('')}
            </select>
        </td>
        <td><input type="text" class="form-input" aria-label="Department" maxlength="100" value="${escapeAttr(user.department || '')}" data-field="department"></td>
        <td><input type="email" class="form-input" aria-label="Email" value="${escapeAttr(user.email || '')}" data-field="email"></td>
        <td><span class="badge ${user.is_active ? 'success' : 'danger'}">${user.is_active ? 'Active' : 'Inactive'}</span></td>
        <td class="action-btns">
            <button class="btn btn-success btn-sm" onclick="saveUserEdit('${jsId(id)}', this)">Save</button>
            <button class="btn btn-secondary btn-sm" onclick="cancelUserEdit(this)">Cancel</button>
        </td>
    `;
};

window.saveUserEdit = async function(id, btn) {
    const tr = btn?.closest?.('tr');
    if (!tr) return;
    const getVal = (field) => tr.querySelector(`[data-field="${field}"]`)?.value.trim() || '';
    const payload = {
        name: getVal('name'),
        email: getVal('email'),
        role: getVal('role'),
        department: getVal('department')
    };
    if (!payload.name || !payload.email) {
        notify('Name and email are required', 'warning');
        return;
    }
    // Disable Save AND Cancel while in flight: cancelling mid-save used to
    // re-render the row underneath the pending request.
    tr.querySelectorAll('button').forEach(b => { b.disabled = true; });
    try {
        const updated = await apiPatchUser(id, payload);
        const user = allUsers.find(u => String(u.id) === String(id));
        // Prefer the server's normalized record (trimmed name, lower-cased
        // email, empty department stored as null) over the raw payload.
        if (user) Object.assign(user, updated?.data && typeof updated.data === 'object' ? updated.data : payload);
        notify('User updated', 'success');
        usersCurrentPage = Math.max(1, usersCurrentPage);
        loadUsers();
    } catch (err) {
        console.error('User update failed:', err);
        notify(`Update failed: ${err?.message || 'no server endpoint for editing users'}`, 'error');
        tr.querySelectorAll('button').forEach(b => { b.disabled = false; });
    }
};

async function apiPatchUser(id, payload) {
    // APP.API has no .patch(), but .request() covers it — and brings the
    // shared token handling, 401 session-expiry redirect and error parsing
    // that the hand-rolled fetch here lacked.
    return APP.API.request(`/admin/users/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload)
    });
}

window.cancelUserEdit = function(btn) {
    if (btn) btn.disabled = true;
    loadUsers();
};

window.toggleUserActive = async function(id, btn) {
    const user = allUsers.find(u => String(u.id) === String(id));
    const tr = btn?.closest?.('tr');
    if (!user || usersToggleInFlight.has(String(id))) return;
    usersToggleInFlight.add(String(id));
    const rollbackState = user.is_active;
    user.is_active = !rollbackState;
    if (tr) {
        tr.style.opacity = '0.5';
        tr.querySelectorAll('button').forEach(b => b.disabled = true);
    }
    try {
        // Toggle flips server-side, so a stale local copy would flip the
        // wrong way; trust the isActive the server reports back.
        const res = await APP.API.put(`/admin/users/${encodeURIComponent(id)}/toggle-active`, {});
        if (typeof res?.isActive === 'boolean') user.is_active = res.isActive;
        notify(`User ${user.is_active ? 'activated' : 'deactivated'}`, 'success');
    } catch (err) {
        console.error('Toggle active failed:', err);
        user.is_active = rollbackState;
        notify(`Status change failed: ${err?.message || 'request failed'}`, 'error');
    } finally {
        usersToggleInFlight.delete(String(id));
        loadUsers();
    }
};

function notify(message, type) {
    if (typeof showToast === 'function') showToast(message, type);
    else if (window.Toast?.show) window.Toast.show({ type, message });
}

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str == null ? '' : String(str);
    // innerHTML does not escape quotes; this is also used inside attribute values.
    return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function escapeAttr(str) {
    return escapeHtml(str).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// For onclick="fn('${...}')" contexts: escapeHtml's &#39; is decoded back to a
// quote by the HTML parser before the JS runs, so it cannot protect a JS string
// literal. Escape for the JS string first, then the attribute.
function jsId(value) {
    return String(value ?? '').replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

function showAddUserModal() {
    const modal = document.getElementById('addUserModal');
    if (modal) {
        modal.style.display = 'flex';
        modal.querySelector('input, select')?.focus();
    }
}

function closeAddUserModal() {
    const modal = document.getElementById('addUserModal');
    if (modal) {
        modal.style.display = 'none';
    }
}

document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
        const modal = document.getElementById('addUserModal');
        if (modal && modal.style.display === 'flex') closeAddUserModal();
    }
});

document.getElementById('addUserModal')?.addEventListener('click', (event) => {
    if (event.target && event.target.id === 'addUserModal') closeAddUserModal();
});

function exportUsers() {
    const items = getFilteredUsers();
    if (!items.length) {
        notify('No users to export', 'info');
        return;
    }
    const rows = [['Reg No', 'Name', 'Role', 'Department', 'Email', 'Status']];
    items.forEach(u => {
        rows.push([
            u.registration_number || '-',
            u.name || '',
            u.role || '',
            u.department || '--',
            u.email || '--',
            u.is_active ? 'Active' : 'Inactive'
        ]);
    });
    // Names and emails are user-controlled: a cell starting with = + - @ would run
    // as a formula when this file is opened in Excel/Sheets, so mark it as text.
    const neutralize = (v) => {
        const text = String(v ?? '');
        return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    };
    const csv = rows.map(r => r.map(v => `"${neutralize(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'users.csv'; a.click();
    URL.revokeObjectURL(url);
}

function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn.apply(this, a), ms); }; }
