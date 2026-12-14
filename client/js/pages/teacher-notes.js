// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('teacher')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires teacher role');
  }
})();

(function () {
    'use strict';

    let materials = [];
    let materialsLoadFailed = false;
    let statusFilter = 'all';
    let currentDetail = null;
    let lastFocusedElement = null;

    // Server file limits (server/routes/file.routes.js, the /api/files/upload
    // endpoint this page uses): MAX_FILE_SIZE env or 10 MB by default (render.yaml
    // sets 10485760), MIME allow-list enforced there; the extension check here
    // is advisory so oversized/wrong files fail before the upload round-trip.
    const MAX_FILE_BYTES = 10 * 1024 * 1024;
    const ALLOWED_FILE_EXTS = ['pdf', 'doc', 'docx', 'ppt', 'pptx', 'jpg', 'jpeg', 'png', 'txt', 'zip'];

    function validateSelectedFile(file) {
        if (!file) return '';
        if (file.size > MAX_FILE_BYTES) return 'File is too large. Maximum size is 10 MB.';
        if (file.size === 0) return 'Selected file is empty.';
        const name = String(file.name || '');
        const dot = name.lastIndexOf('.');
        const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
        if (ext && !ALLOWED_FILE_EXTS.includes(ext)) {
            return 'Unsupported file type. Allowed: PDF, DOC, DOCX, PPT, PPTX, JPG, PNG, TXT, ZIP.';
        }
        return '';
    }

    // files carry approved (boolean) + status ('approved'|'pending'|'rejected',
    // see file.routes toPublicFile and admin reject in admin.routes.js).
    function materialStatus(m) {
        const status = String(m?.status || '').toLowerCase();
        if (status === 'rejected') return 'rejected';
        if (m?.approved === true || status === 'approved') return 'approved';
        return 'pending';
    }

    const els = {};

    function esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // Escape for a single-quoted JS string inside a double-quoted onclick
    // attribute: backslash/quote/newline for JS, & " < > for the attribute.
    function jsId(id) { return String(id ?? '').replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n'); }

    function authHeaders() {
        const t = window.APP?.Storage?.get?.('accessToken');
        return t ? { Authorization: `Bearer ${t}` } : {};
    }

    function notify(message, type) {
        if (window.Toast?.show) window.Toast.show({ type, message });
        else console.log(`[${type}] ${message}`);
    }

    function cacheEls() {
        els.form = document.getElementById('uploadNotesForm');
        els.file = document.getElementById('file');
        els.filePreview = document.getElementById('filePreview');
        els.search = document.getElementById('searchInput');
        els.categoryFilter = document.getElementById('categoryFilter');
        els.departmentFilter = document.getElementById('departmentFilter');
        els.tableBody = document.getElementById('notesTableBody');
        els.popular = document.getElementById('popularMaterials');
        els.modal = document.getElementById('detailsModal');
        els.modalTitle = document.getElementById('modalTitle');
        els.modalBody = document.getElementById('modalBody');
    }

    function bindEvents() {
        els.file?.addEventListener('change', () => {
            const file = els.file.files?.[0];
            if (!els.filePreview) return;
            const problem = validateSelectedFile(file);
            if (problem) {
                notify(problem, 'error');
                els.file.value = '';
                els.filePreview.innerHTML = '';
                els.filePreview.classList.remove('active');
                return;
            }
            els.filePreview.innerHTML = file
                ? `<div style="padding:0.75rem;"> <strong>${esc(file.name)}</strong> (${(file.size / 1024 / 1024).toFixed(2)} MB)</div>`
                : '';
            // .file-preview is display:none until .active (page CSS).
            els.filePreview.classList.toggle('active', Boolean(file));
        });

        els.form?.addEventListener('submit', handleUpload);

        els.search?.addEventListener('input', debounce(renderTable, 300));
        els.categoryFilter?.addEventListener('change', renderTable);
        els.departmentFilter?.addEventListener('change', renderTable);

        document.querySelectorAll('.filter-tabs .tab-btn[data-filter]').forEach(btn => {
            btn.addEventListener('click', () => {
                document.querySelectorAll('.filter-tabs .tab-btn').forEach(b => {
                    b.classList.remove('active');
                    b.setAttribute('aria-pressed', 'false');
                });
                btn.classList.add('active');
                btn.setAttribute('aria-pressed', 'true');
                statusFilter = btn.dataset.filter || 'all';
                renderTable();
            });
        });

        els.modal?.addEventListener('click', (e) => {
            if (e.target === els.modal) closeDetailsModal();
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && currentDetail) closeDetailsModal();
        });
    }

    function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn.apply(null, a), ms); }; }

    async function loadMaterials() {
        try {
            // Server caps limit at 100 and returns pagination.totalPages; walk
            // every page so stats/table are not silently truncated at 100.
            // mine=true is filtered server-side by uploaded_by (file.routes),
            // so no client-side owner re-filter on a possibly-different id shape.
            let all = [];
            let page = 1;
            let totalPages = 1;
            do {
                const resp = await fetch(`/api/files?mine=true&limit=100&page=${page}`, { headers: authHeaders() });
                if (!resp.ok) throw new Error(`Request failed (${resp.status})`);
                const payload = await resp.json();
                all = all.concat(payload?.data?.files || []);
                const reported = Number(payload?.data?.pagination?.totalPages);
                totalPages = Number.isFinite(reported) && reported > 0 ? reported : page;
                page += 1;
            } while (page <= totalPages);
            materialsLoadFailed = false;
            materials = all;
        } catch (err) {
            console.error('Failed to load study materials:', err);
            materials = [];
            materialsLoadFailed = true;
            notify(`Failed to load your study materials: ${err.message || 'request failed'}`, 'error');
            ['totalNotes', 'approvedNotes', 'pendingNotes', 'totalDownloads'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.textContent = '—';
            });
            if (els.tableBody) els.tableBody.innerHTML = '<tr><td colspan="9" class="loading-text">Could not load your uploads. Check your connection and refresh.</td></tr>';
            if (els.popular) els.popular.innerHTML = '<div class="loading-text">Could not load popular materials. Check your connection and refresh.</div>';
            return; // keep error state instead of fake 0 stats / empty copy; renderTable() below is skipped
        }
        updateStats();
        renderTable();
        renderPopular();
    }

    function updateStats() {
        const setEl = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
        setEl('totalNotes', materials.length);
        setEl('approvedNotes', materials.filter(m => materialStatus(m) === 'approved').length);
        setEl('pendingNotes', materials.filter(m => materialStatus(m) === 'pending').length);
        setEl('totalDownloads', materials.reduce((sum, m) => sum + Number(m.download_count || 0), 0));
    }

    async function handleUpload(e) {
        e.preventDefault();

        const file = els.file?.files?.[0];
        const title = document.getElementById('noteTitle')?.value?.trim();
        const subject = document.getElementById('subject')?.value?.trim();
        const description = document.getElementById('description')?.value?.trim();
        const category = document.getElementById('category')?.value;
        const unit = document.getElementById('unit')?.value?.trim();
        const department = document.getElementById('department')?.value;
        const year = document.getElementById('year')?.value;
        const semester = document.getElementById('semester')?.value;
        const tags = document.getElementById('tags')?.value?.trim();

        if (!title || !subject || !description || !category || !unit || !department || !year || !semester || !file) {
            notify('Please fill in all required fields and choose a file', 'error');
            return;
        }

        const fileProblem = validateSelectedFile(file);
        if (fileProblem) {
            notify(fileProblem, 'error');
            return;
        }

        const metadata = [unit && `Unit: ${unit}`, department && `Dept: ${department}`, year && `Year ${year}`, semester && `Semester ${semester}`, tags && `Tags: ${tags}`]
            .filter(Boolean).join(' | ');
        const composedDescription = metadata
            ? `${title} — ${description} (${metadata})`
            : `${title} — ${description}`;

        const formData = new FormData();
        formData.append('file', file);
        formData.append('category', category);
        formData.append('subject', subject);
        formData.append('description', composedDescription);

        const submitBtn = els.form.querySelector('[type="submit"]');
        const submitBtnHtml = submitBtn ? submitBtn.innerHTML : '';
        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = 'Uploading…';
        }

        try {
            const resp = await fetch('/api/files/upload', {
                method: 'POST',
                headers: authHeaders(),
                body: formData
            });
            const payload = await resp.json().catch(() => null);
            if (!resp.ok) throw new Error(payload?.message || `Upload failed (${resp.status})`);
            notify(payload?.message || 'Material uploaded — pending admin approval', 'success');
            resetForm();
            await loadMaterials();
        } catch (err) {
            console.error('Upload failed:', err);
            notify(err.message || 'Failed to upload material', 'error');
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.innerHTML = submitBtnHtml;
            }
        }
    }

    window.resetForm = function () {
        els.form?.reset();
        if (els.filePreview) {
            els.filePreview.innerHTML = '';
            els.filePreview.classList.remove('active');
        }
    };

    function visibleMaterials() {
        const search = (els.search?.value || '').toLowerCase();
        const category = els.categoryFilter?.value || '';
        const department = els.departmentFilter?.value || '';

        return materials.filter(m => {
            if (category && m.category !== category) return false;
            if (department && String(deptFromDescription(m.description) || '').toUpperCase() !== String(department).toUpperCase()) return false;
            if (search && !`${m.original_name} ${m.subject} ${m.description}`.toLowerCase().includes(search)) return false;
            return true;
        }).filter(m => {
            if (statusFilter === 'all') return true;
            return materialStatus(m) === statusFilter;
        });
    }

    function renderTable() {
        if (!els.tableBody) return;
        const items = visibleMaterials();

        if (!items.length) {
            els.tableBody.innerHTML = materialsLoadFailed
                ? '<tr><td colspan="9" class="loading-text">Could not load your uploads. Check your connection and refresh.</td></tr>'
                : materials.length
                    ? '<tr><td colspan="9" class="loading-text">No materials match your filters</td></tr>'
                    : '<tr><td colspan="9" class="loading-text">No study materials uploaded yet</td></tr>';
            return;
        }

        els.tableBody.innerHTML = items.map(m => {
            const st = materialStatus(m);
            const badgeClass = st === 'approved' ? 'badge badge-success' : st === 'rejected' ? 'badge badge-danger' : 'badge badge-warning';
            const badgeLabel = st === 'approved' ? 'Approved' : st === 'rejected' ? 'Rejected' : 'Pending';
            return `
            <tr>
                <td><strong>${esc(prettyName(m))}</strong></td>
                <td>${esc(m.subject || '-')}</td>
                <td>${esc(m.category || '-')}</td>
                <td>${esc(deptFromDescription(m.description))}</td>
                <td>${esc(yearFromDescription(m.description))}</td>
                <td><span class="${badgeClass}">${badgeLabel}</span></td>
                <td>${Number(m.download_count || 0)}</td>
                <td>${m.created_at ? esc(new Date(m.created_at).toLocaleDateString()) : '-'}</td>
                <td>
                    <button type="button" class="btn-icon" title="Details" aria-label="View details" onclick="showMaterialDetails('${jsId(m.id)}')">
                        <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 10v6"/><circle cx="12" cy="7.5" r=".75" fill="currentColor"/></svg>
                    </button>
                    <a class="btn-icon" title="Download" aria-label="Download material" href="/api/files/download/${encodeURIComponent(String(m.id))}">
                        <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="M7.5 10.5L12 15l4.5-4.5"/><path d="M5 19.5h14"/></svg>
                    </a>
                    <button type="button" class="btn-icon" title="Delete" aria-label="Delete material" onclick="deleteMaterial('${jsId(m.id)}', this)">
                        <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M9.5 4h5"/><path d="M6.5 7l1 13h9l1-13"/></svg>
                    </button>
                </td>
            </tr>
        `;
        }).join('');
    }

    function prettyName(m) {
        return String(m.description || '').split('(')[0].split('—')[0].trim() || m.original_name || '-';
    }

    function deptFromDescription(desc) {
        const match = String(desc || '').match(/Dept:\s*(\w+)/);
        return match ? match[1] : '--';
    }

    function yearFromDescription(desc) {
        const match = String(desc || '').match(/Year\s+(\d+)/i);
        return match ? match[1] : '--';
    }

    function renderPopular() {
        if (!els.popular) return;
        const top = [...materials].sort((a, b) => Number(b.download_count || 0) - Number(a.download_count || 0)).slice(0, 5);
        if (!top.length) {
            els.popular.innerHTML = materialsLoadFailed
                ? '<div class="loading-text">Could not load popular materials. Check your connection and refresh.</div>'
                : '<div class="loading-text">No download data yet</div>';
            return;
        }
        els.popular.innerHTML = top.map(m => `
            <div class="card" style="margin-bottom:0.5rem;">
                <div class="card-header"><strong>${esc(prettyName(m))}</strong></div>
                <div class="card-body"> ${Number(m.download_count || 0)} downloads • ${esc(m.subject || '-')}</div>
            </div>
        `).join('');
    }

    window.showMaterialDetails = function (id) {
        const m = materials.find(item => String(item.id) === String(id));
        if (!m || !els.modalBody) return;
        currentDetail = m;

        if (els.modalTitle) els.modalTitle.textContent = prettyName(m);
        const st = materialStatus(m);
        const statusLabel = st === 'approved' ? 'Approved' : st === 'rejected' ? 'Rejected' : 'Pending approval';
        els.modalBody.innerHTML = `
            <p><strong>File:</strong> ${esc(m.original_name || '-')}</p>
            <p><strong>Subject:</strong> ${esc(m.subject || '-')}</p>
            <p><strong>Category:</strong> ${esc(m.category || '-')}</p>
            <p><strong>Status:</strong> ${statusLabel}</p>
            <p><strong>Downloads:</strong> ${Number(m.download_count || 0)}</p>
            <p><strong>Description:</strong></p>
            <p style="white-space:pre-wrap;">${esc(m.description || '-')}</p>
        `;
        lastFocusedElement = document.activeElement;
        if (els.modal) els.modal.style.display = 'flex';
        els.modal?.querySelector('.modal-close')?.focus();
    };

    window.closeDetailsModal = function () {
        if (els.modal) els.modal.style.display = 'none';
        currentDetail = null;
        if (lastFocusedElement && lastFocusedElement.isConnected) lastFocusedElement.focus();
        lastFocusedElement = null;
    };

    const DELETE_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M9.5 4h5"/><path d="M6.5 7l1 13h9l1-13"/></svg>';
    window.deleteMaterial = function (id, btn) {
        if (!btn.dataset.confirming) {
            btn.dataset.confirming = 'true';
            btn.textContent = 'Confirm?';
            const target = materials.find(item => String(item.id) === String(id));
            btn.setAttribute('aria-label', target ? `Confirm delete ${prettyName(target)}` : 'Confirm delete');
            setTimeout(() => {
                if (btn.isConnected) {
                    delete btn.dataset.confirming;
                    btn.innerHTML = DELETE_ICON_SVG;
                    btn.setAttribute('aria-label', 'Delete material');
                }
            }, 4000);
            return;
        }
        btn.disabled = true;
        fetch(`/api/files/${encodeURIComponent(id)}`, { method: 'DELETE', headers: authHeaders() })
            .then(async resp => {
                if (!resp.ok) {
                    const payload = await resp.json().catch(() => null);
                    throw new Error(payload?.message || `Delete failed (${resp.status})`);
                }
                notify('Material deleted', 'success');
                await loadMaterials();
            })
            .catch(err => {
                console.error('Delete failed:', err);
                btn.disabled = false;
                notify(err.message || 'Failed to delete material', 'error');
            });
    };

    document.addEventListener('DOMContentLoaded', () => {
        cacheEls();
        bindEvents();
        loadMaterials();
    });
})();
