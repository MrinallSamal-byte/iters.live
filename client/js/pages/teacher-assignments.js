// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('teacher')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires teacher role');
  }
})();

'use strict';

let createdAssignments = [];
let assignmentCreating = false;
let gradingContext = null;
let gradingSubmitting = false;
let currentAssignmentFilter = 'all';
let modalReturnFocus = null;

document.addEventListener('DOMContentLoaded', async () => {
    // Keep the HTML "Loading…" placeholders until the first loads settle;
    // rendering the empty lists here flashed a false "nothing here" state.
    renderAssignmentStats();

    document.querySelectorAll('.tab-btn[data-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
            currentAssignmentFilter = btn.dataset.filter || 'all';
            document.querySelectorAll('.tab-btn[data-filter]').forEach((other) => {
                const isActive = other === btn;
                other.classList.toggle('active', isActive);
                other.setAttribute('aria-pressed', String(isActive));
            });
            renderAssignmentsList();
        });
    });

    // Bind forms before the first loads finish so a slow request cannot leave
    // the page's forms (and Escape handling) inert.
    const form = document.getElementById('createAssignmentForm');
    if (form) form.addEventListener('submit', handleCreateAssignment);

    const gradingForm = document.getElementById('gradingForm');
    if (gradingForm) gradingForm.addEventListener('submit', handleGradeSubmit);

    ['assignmentModal', 'gradingModal'].forEach((id) => {
        const modal = document.getElementById(id);
        if (modal) {
            modal.addEventListener('click', (event) => {
                if (event.target === modal) {
                    if (id === 'assignmentModal') closeModal();
                    else closeGradingModal();
                }
            });
        }
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            closeModal();
            closeGradingModal();
            return;
        }
        if (event.key !== 'Tab') return;
        const modal = getOpenModal();
        if (!modal) return;
        const focusables = modalFocusables(modal);
        if (!focusables.length) {
            event.preventDefault();
            modal.focus({ preventScroll: true });
            return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (document.activeElement === modal || (event.shiftKey && document.activeElement === first)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus({ preventScroll: true });
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus({ preventScroll: true });
        }
    });

    await Promise.all([loadMyAssignments(), loadPendingSubmissions()]);

    // In production /dashboard/:page 302s to /r/<base64(path?query)> and the
    // file is served keeping that encoded URL, so the deep-link query never
    // reaches location.search. Recover it from the encoded redirect (the
    // pattern chatbot.js/mobile-navigation.js use), merged over the visible
    // query string as fallback (localhost/direct loads).
    const params = new URLSearchParams();
    try {
        const pathname = window.location.pathname || '';
        let decodedUrl = '';
        if (window.LinkEncoding && typeof window.LinkEncoding.getEncodedRedirectUrl === 'function') {
            decodedUrl = String(window.LinkEncoding.getEncodedRedirectUrl(pathname) || '');
        } else if (pathname.startsWith('/r/')) {
            // LinkEncoding not loaded: decode the token directly (the server
            // strips base64 padding, so restore it before atob).
            let token = pathname.slice(3).replace(/-/g, '+').replace(/_/g, '/');
            while (token.length % 4) token += '=';
            decodedUrl = decodeURIComponent(escape(atob(token)));
        }
        const queryIndex = decodedUrl.indexOf('?');
        if (queryIndex !== -1) {
            const encodedParams = new URLSearchParams(decodedUrl.slice(queryIndex + 1).split('#')[0]);
            // Mirror getMergedUrlParams (payment-details/notes): only merge
            // non-empty decoded values, so an empty encoded value (e.g.
            // `?assignment=`) cannot clobber a real location.search value
            // via the !params.has(key) fallback below.
            encodedParams.forEach((value, key) => {
                if (typeof value === 'string' && value) params.set(key, value);
            });
        }
    } catch (_) {}
    try {
        new URLSearchParams(window.location.search || '').forEach((value, key) => {
            if (!params.has(key)) params.set(key, value);
        });
    } catch (_) {}
    const initialAssignment = (params.get('assignment') || '').trim();
    const initialStudent = (params.get('student') || '').trim();
    if (initialAssignment) {
        openGradingModal(initialAssignment, initialStudent || undefined);
    }
});

function assignmentsAuthHeaders() {
    let token = '';
    try {
        token = (window.APP && APP.Storage && APP.Storage.get('accessToken')) || '';
    } catch (_) {}
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
}

function assignmentsEscape(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ));
}

// For onclick="fn(${...})" contexts: assignmentsEscape alone is not enough —
// the HTML parser decodes entities (e.g. &#39;) back to quotes before the
// handler runs. JSON.stringify produces a complete JS string literal
// (escaping quotes, backslashes and control characters), then attribute-
// escape it; the parser restores the literal for the JS engine.
function assignmentsJsArg(value) {
    return assignmentsEscape(JSON.stringify(String(value ?? '')));
}

function assignmentsToast(type, message, title) {
    if (window.Toast && typeof window.Toast.show === 'function') {
        window.Toast.show({ type, title, message });
    }
}

const ASSIGN_MONO_ERROR_STYLE = 'font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.75rem; color: var(--danger, #ff6b6b); margin-top: 0.25rem; word-break: break-word;';

function setAssignmentFieldError(inputEl, message) {
    if (!inputEl || !inputEl.parentElement) return;
    clearAssignmentFieldError(inputEl);
    const err = document.createElement('div');
    err.className = 'field-mono-error';
    err.setAttribute('style', ASSIGN_MONO_ERROR_STYLE);
    err.textContent = message;
    inputEl.insertAdjacentElement('afterend', err);
    inputEl.addEventListener('input', () => clearAssignmentFieldError(inputEl), { once: true });
    inputEl.addEventListener('change', () => clearAssignmentFieldError(inputEl), { once: true });
}

function clearAssignmentFieldError(inputEl) {
    if (!inputEl || !inputEl.parentElement) return;
    const existing = inputEl.parentElement.querySelector('.field-mono-error');
    if (existing) existing.remove();
}

function setStat(statId, value) {
    const el = document.getElementById(statId);
    if (el) el.textContent = value;
}

function renderAssignmentStats(stats) {
    if (!stats) {
        setStat('totalAssignments', '--');
        setStat('activeAssignments', '--');
        setStat('pendingSubmissions', '--');
        setStat('avgSubmissionRate', '--%');
        return;
    }
    setStat('totalAssignments', stats.totalAssignments === null || stats.totalAssignments === undefined ? '0' : String(stats.totalAssignments));
    setStat('activeAssignments', stats.activeAssignments === null || stats.activeAssignments === undefined ? '0' : String(stats.activeAssignments));
    setStat('pendingSubmissions', stats.pendingSubmissions === null || stats.pendingSubmissions === undefined ? '0' : String(stats.pendingSubmissions));
    setStat('avgSubmissionRate', stats.avgSubmissionRate === null || stats.avgSubmissionRate === undefined
        ? '--%'
        : `${stats.avgSubmissionRate}%`);
}

// Assignments are stored on the server: without this fetch a teacher would lose
// sight of everything they created as soon as the page was reloaded.
async function loadMyAssignments() {
    try {
        const resp = await fetch('/api/assignments/mine', { headers: assignmentsAuthHeaders() });
        const payload = await resp.json().catch(() => ({}));
        if (!resp.ok || !payload.success) throw new Error(payload.message || `Request failed (${resp.status})`);
        createdAssignments = payload.data || [];
        renderAssignmentsList();
        renderAssignmentStats(payload.stats);
    } catch (err) {
        const container = document.getElementById('assignmentsList');
        if (container) {
            container.innerHTML = `<div class="loading-text">Could not load your assignments.<br>${assignmentsEscape(err.message)}</div>`;
        }
    }
}

async function loadPendingSubmissions() {
    const tbody = document.getElementById('submissionsTableBody');
    if (!tbody) return;
    try {
        const resp = await fetch('/api/teacher/submissions?status=pending', { headers: assignmentsAuthHeaders() });
        const payload = await resp.json().catch(() => ({}));
        if (!resp.ok || !payload.success) throw new Error(payload.message || payload.error || `Request failed (${resp.status})`);
        const rows = payload.data || [];
        setStat('pendingCount', String(rows.length));
        if (!rows.length) {
            tbody.innerHTML = '<tr><td colspan="6" class="loading-text">No pending submissions right now.</td></tr>';
            return;
        }
        tbody.innerHTML = rows.map((row) => `
            <tr>
                <td>${assignmentsEscape(row.assignment_title)}</td>
                <td>${assignmentsEscape(row.student_name)}</td>
                <td>${assignmentsEscape(row.student_reg)}</td>
                <td>${assignmentsEscape(row.submitted_at ? new Date(row.submitted_at).toLocaleString() : '-')}</td>
                <td>${assignmentsEscape(row.status === 'submitted' ? `Awaiting grade${row.is_late ? ' · late' : ''}` : row.status)}</td>
                <td><button type="button" class="btn btn-sm btn-secondary" onclick="openGradingModal(${assignmentsJsArg(row.assignment_id)}, ${assignmentsJsArg(row.student_id)})">Grade</button></td>
            </tr>
        `).join('');
    } catch (err) {
        tbody.innerHTML = `<tr><td colspan="6" class="loading-text">Could not load submissions.<br>${assignmentsEscape(err.message)}</td></tr>`;
    }
}

function formatDeadline(deadline) {
    const parsed = Date.parse(deadline);
    if (Number.isNaN(parsed)) return String(deadline || '-');
    return new Date(parsed).toLocaleDateString();
}

function assignmentMatchesFilter(a) {
    if (currentAssignmentFilter === 'active') return a.is_open !== false;
    if (currentAssignmentFilter === 'closed') return a.is_open === false;
    // No server-side "graded" assignment status exists; "Graded" here means
    // every submission so far has a grade (and at least one exists).
    if (currentAssignmentFilter === 'graded') {
        return Boolean(a.counts && a.counts.submitted > 0 && a.counts.pending === 0);
    }
    return true;
}

function renderAssignmentsList() {
    const container = document.getElementById('assignmentsList');
    if (!container) return;

    if (!createdAssignments.length) {
        container.innerHTML = '<div class="loading-text">Nothing here yet.<br>Assignments you create will appear here.</div>';
        return;
    }

    const visible = createdAssignments.filter(assignmentMatchesFilter);
    if (!visible.length) {
        container.innerHTML = '<div class="loading-text">No assignments match this filter.</div>';
        return;
    }

    container.innerHTML = visible.map((a) => `
        <div class="assignment-card">
            <div class="assignment-header">
                <div>
                    <h4 class="assignment-title">${assignmentsEscape(a.title)}</h4>
                    <p class="assignment-subject">${assignmentsEscape(a.subject)}</p>
                </div>
                <span class="assignment-status ${a.is_open === false ? 'status-closed' : 'status-active'}">${a.is_open === false ? 'Closed' : 'Active'}</span>
            </div>
            <div class="assignment-meta">
                <span class="meta-item">${assignmentsEscape(a.department)} · Year ${assignmentsEscape(a.year)}</span>
                <span class="meta-item">${assignmentsEscape(a.total_marks)} marks</span>
                <span class="meta-item">Due ${assignmentsEscape(formatDeadline(a.deadline))}</span>
                ${a.counts ? `<span class="meta-item">${assignmentsEscape(a.counts.submitted)}/${assignmentsEscape(a.counts.expected)} submitted · ${assignmentsEscape(a.counts.pending)} to grade${a.counts.late ? ` · ${assignmentsEscape(a.counts.late)} late` : ''}</span>` : ''}
            </div>
            <p style="font-size: 0.875rem; color: var(--text-secondary);">${assignmentsEscape(a.description)}</p>
            <div class="assignment-actions">
                <button type="button" class="btn btn-sm btn-primary" onclick="viewAssignment(${assignmentsJsArg(a.id)})">View Details</button>
                <button type="button" class="btn btn-sm btn-secondary" onclick="openGradingModal(${assignmentsJsArg(a.id)})">Grade</button>
            </div>
        </div>
    `).join('');
}

async function handleCreateAssignment(e) {
    e.preventDefault();
    if (assignmentCreating) return;

    const form = document.getElementById('createAssignmentForm');
    const titleInput = document.getElementById('assignmentTitle');
    const subjectInput = document.getElementById('subject');
    const descInput = document.getElementById('description');
    const deptSelect = document.getElementById('department');
    const yearSelect = document.getElementById('year');
    const maxMarksInput = document.getElementById('maxMarks');
    const dueDateInput = document.getElementById('dueDate');
    const dueTimeInput = document.getElementById('dueTime');

    const title = titleInput.value.trim();
    const subject = subjectInput.value.trim();
    const description = descInput.value.trim();
    const department = deptSelect.value;
    const year = yearSelect.value;
    const totalMarks = Number(maxMarksInput.value);
    const dueDate = dueDateInput.value;
    const dueTime = dueTimeInput.value;

    let valid = true;
    if (title.length < 3) { setAssignmentFieldError(titleInput, 'Title must be at least 3 characters'); valid = false; }
    else if (title.length > 200) { setAssignmentFieldError(titleInput, 'Title must be at most 200 characters'); valid = false; }
    if (!subject) { setAssignmentFieldError(subjectInput, 'Subject is required'); valid = false; }
    if (description.length < 10) { setAssignmentFieldError(descInput, 'Description must be at least 10 characters'); valid = false; }
    if (!department) { setAssignmentFieldError(deptSelect, 'Department is required'); valid = false; }
    if (!year) { setAssignmentFieldError(yearSelect, 'Year is required'); valid = false; }
    if (!Number.isFinite(totalMarks) || totalMarks < 1) { setAssignmentFieldError(maxMarksInput, 'Max marks must be at least 1'); valid = false; }
    if (!dueDate) { setAssignmentFieldError(dueDateInput, 'Due date is required'); valid = false; }
    if (!dueTime) { setAssignmentFieldError(dueTimeInput, 'Due time is required'); valid = false; }
    if (!valid) return;

    // The browser knows the teacher's time zone; the server does not. Send an
    // absolute instant so "due 23:59" means 23:59 for the teacher, not for the server.
    const localDeadline = new Date(`${dueDate}T${dueTime}:00`);
    if (Number.isNaN(localDeadline.getTime())) {
        setAssignmentFieldError(dueDateInput, 'Enter a valid due date and time');
        return;
    }
    // Server rejects past deadlines (400); surface it inline instead of a
    // generic toast after a round-trip.
    if (localDeadline.getTime() <= Date.now()) {
        setAssignmentFieldError(dueDateInput, 'Due date must be in the future');
        return;
    }
    const deadline = localDeadline.toISOString();
    const allowLate = Boolean(document.getElementById('allowLate')?.checked);
    const submitBtn = form.querySelector('button[type="submit"]');

    assignmentCreating = true;
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.dataset.originalText = submitBtn.textContent;
        submitBtn.textContent = 'Creating...';
    }

    try {
        const resp = await fetch('/api/assignments', {
            method: 'POST',
            headers: assignmentsAuthHeaders(),
            body: JSON.stringify({
                title,
                description,
                subject,
                department,
                year,
                total_marks: totalMarks,
                deadline,
                allow_late: allowLate
            })
        });
        const payload = await resp.json().catch(() => ({}));
        if (!resp.ok || !payload.success) {
            throw new Error(payload.message || `Request failed (${resp.status})`);
        }

        const notified = payload.data?.notified;
        assignmentsToast(
            'success',
            notified ? `Assignment created. ${notified} student${notified === 1 ? '' : 's'} notified.` : 'Assignment created successfully.',
            'Created'
        );
        form.reset();
        await loadMyAssignments();
    } catch (err) {
        assignmentsToast('error', err.message || 'Failed to create assignment', 'Create failed');
    } finally {
        assignmentCreating = false;
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = submitBtn.dataset.originalText || 'Create Assignment';
        }
    }
}

function resetForm() {
    const form = document.getElementById('createAssignmentForm');
    if (form) {
        form.reset();
        form.querySelectorAll('.field-mono-error').forEach((el) => el.remove());
    }
}

function viewAssignment(id) {
    const assignment = createdAssignments.find((a) => String(a.id) === String(id));
    if (!assignment) return;

    const modalTitle = document.getElementById('modalTitle');
    const modalBody = document.getElementById('modalBody');
    if (modalTitle) modalTitle.textContent = assignment.title;
    if (modalBody) {
        modalBody.innerHTML = `
            <p class="assignment-subject"> ${assignmentsEscape(assignment.subject)}</p>
            <div class="assignment-meta">
                <span class="meta-item"> ${assignmentsEscape(assignment.department)} · Year ${assignmentsEscape(assignment.year)}</span>
                <span class="meta-item"> ${assignmentsEscape(assignment.total_marks)} marks</span>
                <span class="meta-item"> Due ${assignmentsEscape(formatDeadline(assignment.deadline))}</span>
            </div>
            <p style="color: var(--text-primary);">${assignmentsEscape(assignment.description)}</p>
            <p style="margin-top: 1rem; font-size: 0.875rem; color: var(--text-secondary);">Click Grade on this assignment to review and score student submissions.</p>
        `;
    }
    openModal('assignmentModal');
}

function showSubmissionPreview(studentId) {
    const group = document.getElementById('gradeSubmissionPreviewGroup');
    const preview = document.getElementById('gradeSubmissionPreview');
    if (!group || !preview) return;
    const submission = (gradingContext?.submissions || []).find((s) => String(s.student_id) === String(studentId));
    const text = submission?.submission_text || '';
    const hasFile = Boolean(submission?.file_id);
    // Prefill an existing grade so re-grading starts from the saved value
    // instead of a blank form; ungraded submissions start blank. Feedback
    // may be an auto-grade object server-side — only strings are editable here.
    const marksInput = document.getElementById('marksObtained');
    if (marksInput) {
        marksInput.value = submission && submission.status === 'graded' && submission.marks_obtained != null
            ? String(submission.marks_obtained)
            : '';
        clearAssignmentFieldError(marksInput);
    }
    const feedbackInput = document.getElementById('feedback');
    if (feedbackInput) {
        feedbackInput.value = submission && typeof submission.feedback === 'string' ? submission.feedback : '';
    }
    preview.textContent = text;
    if (hasFile) {
        const wrap = document.createElement('div');
        wrap.style.marginTop = text ? '0.6rem' : '0';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-sm btn-secondary';
        btn.textContent = 'Download Attached File';
        btn.addEventListener('click', () => {
            if (window.APP && typeof window.APP.downloadWithAuth === 'function') {
                window.APP.downloadWithAuth(`/api/files/download/${encodeURIComponent(String(submission.file_id))}`, `submission-${submission.file_id}`)
                    .catch((err) => assignmentsToast('error', err.message || 'Download failed', 'Download'));
            } else {
                assignmentsToast('error', 'File download is unavailable right now.', 'Download');
            }
        });
        wrap.appendChild(btn);
        preview.appendChild(wrap);
    }
    group.style.display = (text || hasFile) ? '' : 'none';
}

async function openGradingModal(assignmentId, preselectStudentId) {
    // The assignment may be absent from the locally loaded list (deep link
    // from the dashboard, or /mine failed to load). The submissions request
    // below is still ownership-checked server-side, so do not bail silently;
    // only the max-marks hint comes from the local copy when it is present.
    const assignment = createdAssignments.find((a) => String(a.id) === String(assignmentId));

    // Capture this open's context object: if the teacher opens another
    // assignment (or closes the modal) while this fetch is in flight, the
    // stale response must not write into the newer context — that would
    // render one assignment's submissions under another's id.
    const context = { assignmentId, submissions: [] };
    gradingContext = context;

    const studentSelect = document.getElementById('gradeStudent');
    const marksInput = document.getElementById('marksObtained');
    const feedbackInput = document.getElementById('feedback');
    if (marksInput) {
        marksInput.value = '';
        marksInput.max = assignment?.total_marks || '';
        clearAssignmentFieldError(marksInput);
    }
    if (feedbackInput) feedbackInput.value = '';
    if (studentSelect) {
        studentSelect.innerHTML = '<option value="">Loading submissions...</option>';
        studentSelect.disabled = true;
    }

    openModal('gradingModal');

    try {
        const resp = await fetch(`/api/assignments/${encodeURIComponent(assignmentId)}/submissions`, { headers: assignmentsAuthHeaders() });
        const payload = await resp.json().catch(() => ({}));
        if (!resp.ok || !payload.success) throw new Error(payload.message || `Request failed (${resp.status})`);
        if (gradingContext !== context) return;
        context.submissions = payload.data || [];

        if (studentSelect) {
            if (!context.submissions.length) {
                studentSelect.innerHTML = '<option value="">No submissions yet</option>';
            } else {
                const optionsHtml = context.submissions.map((s) => {
                    const graded = s.status === 'graded' ? ` — graded (${Number(s.marks_obtained || 0)})` : '';
                    const late = s.is_late ? ' — late' : '';
                    const who = s.student_name
                        ? `${s.student_name}${s.registration_number ? ` (${s.registration_number})` : ''}`
                        : s.student_id;
                    return `<option value="${assignmentsEscape(s.student_id)}">${assignmentsEscape(who)}${graded}${late}</option>`;
                }).join('');
                const preselectFound = preselectStudentId
                    && context.submissions.some((s) => String(s.student_id) === String(preselectStudentId));
                // A deep link naming a student with no submission here must
                // not silently grade the first student in the list.
                studentSelect.innerHTML = preselectStudentId && !preselectFound
                    ? `<option value="">Selected student not found — choose a submission</option>${optionsHtml}`
                    : optionsHtml;
                studentSelect.disabled = false;
                if (preselectFound) {
                    studentSelect.value = String(preselectStudentId);
                }
                studentSelect.onchange = () => showSubmissionPreview(studentSelect.value);
                showSubmissionPreview(studentSelect.value);
                if (gradingContext === context) studentSelect.focus({ preventScroll: true });
                if (preselectStudentId && !preselectFound) {
                    assignmentsToast('warning', 'The student from this link has no submission for this assignment. Choose a submission to grade.', 'Grading');
                }
            }
        }
    } catch (err) {
        if (gradingContext !== context) return;
        if (studentSelect) studentSelect.innerHTML = '<option value="">Failed to load submissions</option>';
        assignmentsToast('error', err.message || 'Failed to load submissions', 'Grading');
    }
}

function getOpenModal() {
    return ['assignmentModal', 'gradingModal']
        .map((id) => document.getElementById(id))
        .find((modal) => modal && modal.style.display === 'flex') || null;
}

function modalFocusables(modal) {
    return Array.from(modal.querySelectorAll(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
    )).filter((el) => el.getClientRects().length > 0);
}

function restoreModalFocus() {
    const el = modalReturnFocus;
    modalReturnFocus = null;
    if (el && document.contains(el) && typeof el.focus === 'function') {
        el.focus({ preventScroll: true });
    }
}

function openModal(id) {
    const modal = document.getElementById(id);
    if (!modal) return;
    const alreadyOpen = modal.style.display === 'flex';
    if (!alreadyOpen && !getOpenModal()) modalReturnFocus = document.activeElement;
    modal.style.display = 'flex';
    if (!alreadyOpen) {
        const focusables = modalFocusables(modal);
        (focusables[0] || modal).focus({ preventScroll: true });
    }
}

function closeModal() {
    const modal = document.getElementById('assignmentModal');
    if (modal) modal.style.display = 'none';
    if (!getOpenModal()) restoreModalFocus();
}

function closeGradingModal() {
    const modal = document.getElementById('gradingModal');
    if (modal) modal.style.display = 'none';
    gradingContext = null;
    if (!getOpenModal()) restoreModalFocus();
}

async function handleGradeSubmit(e) {
    e.preventDefault();
    if (gradingSubmitting) return;
    if (!gradingContext) {
        assignmentsToast('warning', 'No submission selected for grading.', 'Nothing to grade');
        return;
    }

    const studentSelect = document.getElementById('gradeStudent');
    const marksInput = document.getElementById('marksObtained');
    const feedbackInput = document.getElementById('feedback');

    if (studentSelect && !studentSelect.value) {
        assignmentsToast('warning', 'No submission selected for grading.', 'Nothing to grade');
        return;
    }
    gradingContext.studentId = studentSelect.value;

    const marksObtained = Number(marksInput.value);
    if (!Number.isFinite(marksObtained) || marksInput.value === '' || marksObtained < 0) {
        setAssignmentFieldError(marksInput, 'Enter a numeric score of 0 or more');
        return;
    }
    const maxMarks = Number(marksInput.max);
    if (Number.isFinite(maxMarks) && maxMarks > 0 && marksObtained > maxMarks) {
        setAssignmentFieldError(marksInput, `Score cannot exceed ${maxMarks}`);
        return;
    }

    const form = document.getElementById('gradingForm');
    const submitBtn = form.querySelector('button[type="submit"]');

    gradingSubmitting = true;
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.dataset.originalText = submitBtn.textContent;
        submitBtn.textContent = 'Saving...';
    }

    try {
        const resp = await fetch(`/api/assignments/${encodeURIComponent(gradingContext.assignmentId)}/grade`, {
            method: 'POST',
            headers: assignmentsAuthHeaders(),
            body: JSON.stringify({
                student_id: gradingContext.studentId,
                marks_obtained: marksObtained,
                feedback: feedbackInput.value.trim() || null
            })
        });
        const payload = await resp.json().catch(() => ({}));
        if (!resp.ok || !payload.success) {
            throw new Error(payload.message || `Request failed (${resp.status})`);
        }
        assignmentsToast('success', payload.message || 'Submission graded.', 'Graded');
        closeGradingModal();
        loadMyAssignments();
        loadPendingSubmissions();
    } catch (err) {
        assignmentsToast('error', err.message || 'Failed to save grade', 'Grade failed');
    } finally {
        gradingSubmitting = false;
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = submitBtn.dataset.originalText || 'Submit Grade';
        }
    }
}
