// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('student')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires student role');
  }
})();

(function () {
    'use strict';

    if (typeof APP === 'undefined' || !APP.isAuthenticated() || APP.getUserRole() !== 'student') {
        window.location.href = '/login.html';
        return;
    }

    const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    const URGENT_WINDOW_MS = 24 * 60 * 60 * 1000;

    // JS string literal safe inside a double-quoted HTML attribute (club ids
    // use the same pattern). escapeHtml alone is not enough here: the browser
    // decodes &#39; back to a quote before the handler runs, ending the string.
    function jsArg(value) {
        return escapeHtml(JSON.stringify(String(value ?? '')));
    }

    let currentAssignments = [];
    let activeAssignment = null;
    // File attached to the already-saved submission (from my-submission).
    // The submit endpoint stores file_id:null when none is sent, so re-sending
    // the existing id is what keeps an edited answer's attachment attached.
    let existingFileId = null;
    // File uploaded during this modal session, cached so a retry after a
    // failed submit reuses it instead of uploading a second copy.
    let uploadedFileId = null;
    let uploadedForKey = '';
    let submitting = false;
    let lastFocusedElement = null;

    // Server file limits (server/routes/file.routes.js): 10 MB by default,
    // MIME allow-list enforced there; the extension check here is advisory.
    const MAX_FILE_BYTES = 10 * 1024 * 1024;
    const ALLOWED_FILE_EXTS = ['pdf', 'doc', 'docx', 'ppt', 'pptx', 'jpg', 'jpeg', 'png', 'txt', 'zip'];

    function isPastDeadline(assignment) {
        const time = Date.parse(assignment?.deadline || '');
        return Number.isFinite(time) && Date.now() > time;
    }

    // Server blocks late submits only when allow_late === false (legacy rows
    // created before the flag existed are accepted late, see assignment tests).
    function isLateClosed(assignment) {
        return Boolean(assignment) && assignment.allow_late === false && isPastDeadline(assignment);
    }

    function formatSubmittedAt(value) {
        if (!value) return '';
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
    }

    // Auto-grading stores feedback as an object ({auto, results:[...]}), which
    // would render as "[object Object]" if interpolated directly.
    function feedbackText(feedback) {
        if (!feedback) return 'No written feedback.';
        if (typeof feedback === 'string') return `Feedback: ${feedback}`;
        return 'Auto-graded.';
    }

    function showMsg(message, type) {
        if (typeof Toast !== 'undefined' && Toast && typeof Toast[type] === 'function') {
            Toast[type](message);
        } else if (typeof APP.showToast === 'function') {
            APP.showToast(message, type);
        } else if (typeof showToast === 'function') {
            showToast(message, type);
        }
    }

    function downloadAttachedFile(fileId, fallbackName) {
        if (typeof APP.downloadWithAuth !== 'function') {
            showMsg('Downloads are unavailable right now.', 'error');
            return;
        }
        const apiBase = String((typeof APP !== 'undefined' && APP.API_URL) || '/api').replace(/\/+$/, '');
        APP.downloadWithAuth(`${apiBase}/files/download/${encodeURIComponent(String(fileId))}`, fallbackName)
            .catch((error) => {
                console.error('Download failed:', error);
                showMsg(error.message || 'Download failed', 'error');
            });
    }

    function validateSubmissionFile(file) {
        if (!file) return '';
        if (file.size > MAX_FILE_BYTES) return 'File is too large. Maximum size is 10 MB.';
        const ext = (String(file.name || '').split('.').pop() || '').toLowerCase();
        if (ext && !ALLOWED_FILE_EXTS.includes(ext)) {
            return 'Unsupported file type. Allowed: PDF, DOC, DOCX, PPT, PPTX, JPG, PNG, TXT, ZIP.';
        }
        return '';
    }

    async function uploadSubmissionFile(file) {
        const formData = new FormData();
        formData.append('file', file);
        formData.append('category', 'assignment');
        const token = APP.Storage && typeof APP.Storage.get === 'function' ? APP.Storage.get('accessToken') : null;
        const apiBase = String((typeof APP !== 'undefined' && APP.API_URL) || '/api').replace(/\/+$/, '');
        const response = await fetch(`${apiBase}/files/upload`, {
            method: 'POST',
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            body: formData
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok) throw new Error(payload?.message || `Upload failed (${response.status})`);
        if (!payload?.data?.id) throw new Error('Upload failed: the server did not return a file id');
        return payload.data.id;
    }

    function resetSubmitControls() {
        const submitBtn = document.getElementById('subSubmitBtn');
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Submit Work';
        }
        const textarea = document.getElementById('submissionText');
        if (textarea) textarea.disabled = false;
        const fileInput = document.getElementById('submissionFile');
        if (fileInput) {
            fileInput.disabled = false;
            fileInput.value = '';
        }
        existingFileId = null;
        uploadedFileId = null;
        uploadedForKey = '';
    }

    function rememberFocus(modal) {
        if (modal && !modal.contains(document.activeElement)) {
            lastFocusedElement = document.activeElement;
        }
    }

    function restoreFocus() {
        if (lastFocusedElement && typeof lastFocusedElement.focus === 'function') {
            try { lastFocusedElement.focus({ preventScroll: true }); } catch (e) { lastFocusedElement.focus(); }
        }
        lastFocusedElement = null;
    }

    document.addEventListener('DOMContentLoaded', async () => {
        if (typeof NavLoader !== 'undefined') {
            await NavLoader.load('student', 'assignments');
        }

        loadDeadlines();
        loadAssignments();
    });

    async function loadDeadlines() {
        const listEl = document.getElementById('deadlinesList');
        if (!listEl) return;

        try {
            const response = await APP.API.get('/agenda?limit=6');
            if (response && response.success === false) throw new Error(response.message || 'Request failed');
            const items = Array.isArray(response?.items) ? response.items.slice(0, 6) : [];

            if (!items.length) {
                listEl.innerHTML = '<div class="empty-deadlines">NOTHING DUE - YOU ARE CLEAR</div>';
                return;
            }

            listEl.innerHTML = items.map((item) => renderDeadlineItem(item)).join('');
        } catch (error) {
            console.error('Failed to load deadlines:', error);
            showDeadlinesError('Deadlines could not be loaded right now.');
        }
    }

    function renderDeadlineItem(item) {
        const due = new Date(item.dueAt);
        const valid = item.dueAt && !Number.isNaN(due.getTime());
        const month = valid ? MONTHS[due.getMonth()] : '--';
        const day = valid ? String(due.getDate()).padStart(2, '0') : '--';
        const urgent = valid && (due.getTime() - Date.now()) <= URGENT_WINDOW_MS;
        const typeLabel = item.type === 'event' ? 'EVENT' : 'ASSIGNMENT';
        const dueLabel = valid
            ? due.toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' })
            : '';

        return `
            <div class="deadline-item${urgent ? ' is-urgent' : ''}">
                <div class="deadline-date">
                    <span class="deadline-month">${escapeHtml(month)}</span>
                    <span class="deadline-day">${escapeHtml(day)}</span>
                </div>
                <div class="deadline-body">
                    <p class="deadline-title">${escapeHtml(item.title || 'Untitled')}</p>
                    <span class="deadline-type">${typeLabel}</span>
                </div>
                ${dueLabel ? `<span class="deadline-due">${escapeHtml(dueLabel)}</span>` : ''}
            </div>
        `;
    }

    function showDeadlinesError(message) {
        const listEl = document.getElementById('deadlinesList');
        if (!listEl) return;

        listEl.innerHTML = `
            <div class="state-row">
                <p class="state-text">${escapeHtml(message)}</p>
                <button type="button" id="deadlinesRetry" class="reconnect-cta">RETRY</button>
            </div>
        `;

        const retry = document.getElementById('deadlinesRetry');
        if (retry) {
            retry.addEventListener('click', () => {
                listEl.innerHTML = '<div class="loading-text">Loading deadlines...</div>';
                loadDeadlines();
            });
        }
    }

    async function loadAssignments() {
        const listEl = document.getElementById('assignmentsList');
        if (!listEl) return;

        try {
            const response = await APP.API.get('/assignments/student');
            if (response && response.success === false) throw new Error(response.message || 'Request failed');
            const assignments = Array.isArray(response?.data) ? response.data : [];
            currentAssignments = assignments;

            setBadge(assignments.length ? `${assignments.length} SHARED` : 'NONE YET');

            if (!assignments.length) {
                listEl.innerHTML = '<div class="empty-assignments">NOTHING SHARED FOR YOUR CLASS YET</div>';
                return;
            }

            listEl.innerHTML = assignments.map((assignment) => renderAssignmentCard(assignment)).join('');
        } catch (error) {
            console.error('Failed to load assignments:', error);
            showAssignmentsError('Assignments could not be loaded right now.');
        }
    }

    function renderAssignmentCard(assignment) {
        const status = resolveStatus(assignment);
        const deadline = formatDeadline(assignment.deadline);

        let actionBtn = '';
        if (assignment.submission_status === 'graded') {
            actionBtn = `<button class="btn btn-sm btn-outline" onclick="openSubmissionModal(${jsArg(assignment.id)})">View Grade</button>`;
        } else if (assignment.submission_status === 'submitted') {
            actionBtn = `<button class="btn btn-sm btn-outline" onclick="openSubmissionModal(${jsArg(assignment.id)})">View / Edit Work</button>`;
        } else if (assignment.is_overdue && assignment.allow_late === false) {
            actionBtn = `<button class="btn btn-sm btn-secondary" disabled>Submissions Closed</button>`;
        } else {
            actionBtn = `<button class="btn btn-sm btn-primary" onclick="openSubmissionModal(${jsArg(assignment.id)})">Submit Work</button>`;
        }

        return `
            <article class="assignment-card" style="display:flex; flex-direction:column; justify-content:space-between;">
                <div>
                    <div class="assignment-card-top">
                        <h4 class="assignment-title">${escapeHtml(assignment.title || 'Untitled assignment')}</h4>
                        <span class="status-pill ${status.className}">${status.label}</span>
                    </div>
                    <div class="assignment-meta" style="margin-top:0.5rem;">
                        <span>${escapeHtml(assignment.subject || 'GENERAL')}</span>
                        ${deadline ? `<span>DUE ${escapeHtml(deadline)}</span>` : ''}
                        ${assignment.total_marks != null && assignment.total_marks !== '' ? `<span>${escapeHtml(String(assignment.total_marks))} MARKS</span>` : ''}
                    </div>
                    ${assignment.description ? `<p class="assignment-desc" style="margin-top:0.75rem;">${escapeHtml(String(assignment.description))}</p>` : ''}
                </div>
                <div style="margin-top:1rem; display:flex; justify-content:flex-end;">
                    ${actionBtn}
                </div>
            </article>
        `;
    }

    function resolveStatus(assignment) {
        if (assignment.submission_status === 'graded') {
            return { label: 'GRADED', className: 'graded' };
        }
        if (assignment.submission_status === 'submitted') {
            return {
                label: assignment.submission_is_late ? 'SUBMITTED (LATE)' : 'SUBMITTED',
                className: 'submitted'
            };
        }
        if (assignment.is_overdue) {
            return {
                label: assignment.allow_late === false ? 'DEADLINE PASSED' : 'OVERDUE (LATE ACCEPTED)',
                className: assignment.allow_late === false ? 'error' : 'pending'
            };
        }
        return { label: 'PENDING', className: '' };
    }

    window.openSubmissionModal = async function openSubmissionModal(assignmentId) {
        const assignment = currentAssignments.find(a => String(a.id) === String(assignmentId));
        if (!assignment) return;
        activeAssignment = assignment;
        const modal = document.getElementById('assignmentSubmissionModal');
        rememberFocus(modal);
        resetSubmitControls();

        document.getElementById('subModalTitle').textContent = assignment.title || 'Assignment Details';
        const deadlineLabel = formatDeadline(assignment.deadline);
        document.getElementById('subAssignmentMeta').textContent = [
            assignment.subject || 'General',
            deadlineLabel ? `Due ${deadlineLabel}` : '',
            assignment.total_marks != null && assignment.total_marks !== '' ? `Total Marks: ${assignment.total_marks}` : ''
        ].filter(Boolean).join(' · ');
        document.getElementById('subAssignmentDesc').textContent = assignment.description || 'No detailed instructions provided.';

        const gradedSec = document.getElementById('subGradedSection');
        const prevSec = document.getElementById('subPreviousSection');
        const closedNotice = document.getElementById('subClosedNotice');
        const attachmentSec = document.getElementById('subAttachmentSection');
        const attachmentBtn = document.getElementById('subAttachmentBtn');
        const form = document.getElementById('assignmentSubmitForm');
        const textarea = document.getElementById('submissionText');

        gradedSec.style.display = 'none';
        prevSec.style.display = 'none';
        closedNotice.style.display = 'none';
        form.style.display = '';
        textarea.value = '';

        if (attachmentSec && attachmentBtn) {
            attachmentBtn.onclick = null;
            if (assignment.attachment_id) {
                attachmentSec.style.display = 'block';
                attachmentBtn.onclick = () => downloadAttachedFile(assignment.attachment_id, 'assignment-attachment');
            } else {
                attachmentSec.style.display = 'none';
            }
        }

        let loadedSubmission = null;
        let previousLoadFailed = false;

        if (assignment.submission_status) {
            try {
                const resp = await APP.API.get(`/assignments/${encodeURIComponent(assignment.id)}/my-submission`);
                const sub = resp?.data;
                if (sub) {
                    loadedSubmission = sub;
                    existingFileId = sub.file_id || null;
                    const prevTextEl = document.getElementById('subPreviousText');
                    const renderPrevious = () => {
                        prevTextEl.textContent = sub.submission_text || '';
                        if (sub.file_id) {
                            const wrap = document.createElement('div');
                            wrap.style.marginTop = sub.submission_text ? '0.6rem' : '0';
                            const btn = document.createElement('button');
                            btn.type = 'button';
                            btn.className = 'btn btn-sm btn-outline';
                            btn.textContent = 'Download Attached File';
                            btn.addEventListener('click', () => {
                                downloadAttachedFile(sub.file_id, `submission-${sub.file_id}`);
                            });
                            wrap.appendChild(btn);
                            prevTextEl.appendChild(wrap);
                        }
                    };
                    if (sub.status === 'graded') {
                        gradedSec.style.display = 'block';
                        document.getElementById('subGradedMarks').textContent = `Score: ${sub.marks_obtained ?? '—'} / ${assignment.total_marks ?? '—'}`;
                        document.getElementById('subGradedFeedback').textContent = feedbackText(sub.feedback);
                        prevSec.style.display = 'block';
                        renderPrevious();
                        const gradedWhen = formatSubmittedAt(sub.submitted_at);
                        document.getElementById('subPreviousStatus').textContent = `Graded${gradedWhen ? ` · Submitted ${gradedWhen}` : ''}`;
                        form.style.display = 'none';
                    } else {
                        prevSec.style.display = 'block';
                        renderPrevious();
                        const submittedWhen = formatSubmittedAt(sub.submitted_at);
                        document.getElementById('subPreviousStatus').textContent = `${submittedWhen ? `Submitted ${submittedWhen}` : 'Submitted'}${sub.is_late ? ' (Late)' : ''}`;
                        textarea.value = sub.submission_text || '';
                    }
                }
            } catch (err) {
                // The endpoint 404s both for "assignment not found" and for
                // "you have not submitted" (server/routes/assignment.routes.js).
                // Only the latter is a genuinely unsubmitted assignment: fall
                // through to the empty form initialised above. Any other
                // failure may hide already-submitted/graded work, so show an
                // error state instead of a misleading empty submit form.
                const errMessage = err?.data?.message || err?.message || '';
                const isNotSubmitted404 = err?.status === 404 && !/assignment not found/i.test(errMessage);
                if (!isNotSubmitted404) {
                    previousLoadFailed = true;
                    console.error('Failed to load previous submission:', err);
                    const prevTextEl = document.getElementById('subPreviousText');
                    if (prevTextEl) prevTextEl.textContent = '';
                    prevSec.style.display = 'block';
                    document.getElementById('subPreviousStatus').textContent =
                        'Your previous submission could not be loaded. Check your connection and reopen this assignment before submitting again.';
                    form.style.display = 'none';
                    if (typeof showToast === 'function') showToast(`Could not load your previous submission: ${err.message || 'request failed'}`, 'error');
                }
            }
        } else if (isLateClosed(assignment)) {
            closedNotice.style.display = 'block';
            form.style.display = 'none';
        }

        // An already-submitted answer that is edited after a no-late deadline
        // cannot be saved either (the server rejects DEADLINE_PASSED before
        // checking for an existing submission): show the previous work with
        // the closed notice instead of an edit form that always fails. The
        // 404 fallthrough above gets the same treatment. A failed previous-
        // submission load already hides the form with its own error state.
        if (!previousLoadFailed && loadedSubmission?.status !== 'graded' && isLateClosed(assignment)) {
            closedNotice.style.display = 'block';
            form.style.display = 'none';
        }

        // The modal may have been closed (Escape/backdrop) while the
        // my-submission fetch above was in flight; don't reopen an orphaned
        // modal whose activeAssignment was already cleared.
        if (activeAssignment !== assignment) return;
        if (!modal) return;
        modal.style.display = 'flex';
        const focusTarget = form.style.display === 'none'
            ? modal.querySelector('.modal-close')
            : textarea;
        if (focusTarget && typeof focusTarget.focus === 'function') {
            try { focusTarget.focus({ preventScroll: true }); } catch (e) { focusTarget.focus(); }
        }
    };

    window.closeSubmissionModal = function closeSubmissionModal() {
        if (submitting) return;
        const modal = document.getElementById('assignmentSubmissionModal');
        if (modal) modal.style.display = 'none';
        activeAssignment = null;
        restoreFocus();
    };

    document.addEventListener('keydown', (event) => {
        const modal = document.getElementById('assignmentSubmissionModal');

        // Escape also cancels an in-flight open (my-submission fetch): the
        // modal is not displayed yet, but clearing activeAssignment stops
        // openSubmissionModal from showing it when the fetch resolves.
        if (event.key === 'Escape') {
            if (activeAssignment) window.closeSubmissionModal();
            return;
        }
        if (!modal || modal.style.display !== 'flex') return;
        if (event.key !== 'Tab') return;

        const focusables = [...modal.querySelectorAll(
            'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
        )].filter((el) => el.getClientRects().length > 0);
        if (!focusables.length) return;

        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (!modal.contains(document.activeElement)) {
            event.preventDefault();
            first.focus();
        } else if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    });

    document.getElementById('submissionFile')?.addEventListener('change', (event) => {
        uploadedFileId = null;
        uploadedForKey = '';
        const file = event.target.files?.[0];
        const problem = validateSubmissionFile(file);
        if (problem) {
            showMsg(problem, 'error');
            event.target.value = '';
        }
    });

    document.getElementById('assignmentSubmissionModal')?.addEventListener('click', (event) => {
        if (event.target && event.target.id === 'assignmentSubmissionModal') {
            window.closeSubmissionModal();
        }
    });

    window.handleAssignmentSubmit = async function handleAssignmentSubmit(event) {
        event.preventDefault();
        if (!activeAssignment || submitting) return;

        const textarea = document.getElementById('submissionText');
        const fileInput = document.getElementById('submissionFile');
        const text = textarea.value.trim();
        const file = fileInput?.files?.[0] || null;

        if (!text && !file && !existingFileId) {
            showMsg('Please enter your solution or link, or attach a file, before submitting.', 'error');
            return;
        }
        const fileProblem = validateSubmissionFile(file);
        if (fileProblem) {
            showMsg(fileProblem, 'error');
            return;
        }

        const submitBtn = document.getElementById('subSubmitBtn');
        submitting = true;
        submitBtn.disabled = true;
        submitBtn.textContent = 'Submitting...';
        textarea.disabled = true;
        if (fileInput) fileInput.disabled = true;

        try {
            let fileId = existingFileId;
            if (file) {
                const key = `${file.name}:${file.size}:${file.lastModified}`;
                if (uploadedForKey !== key || !uploadedFileId) {
                    uploadedFileId = await uploadSubmissionFile(file);
                    uploadedForKey = key;
                }
                fileId = uploadedFileId;
            }

            const payload = { submission_text: text || null };
            if (fileId) payload.file_id = fileId;
            const resp = await APP.API.post(`/assignments/${encodeURIComponent(activeAssignment.id)}/submit`, payload);
            showMsg(resp.message || 'Assignment submitted successfully', 'success');
            submitting = false;
            closeSubmissionModal();
            loadAssignments();
        } catch (err) {
            showMsg(err.message || 'Submission failed', 'error');
        } finally {
            submitting = false;
            submitBtn.disabled = false;
            submitBtn.textContent = 'Submit Work';
            textarea.disabled = false;
            if (fileInput) fileInput.disabled = false;
        }
    };

    function formatDeadline(value) {
        if (!value) return '';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '';
        return date.toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    }

    function showAssignmentsError(message) {
        const listEl = document.getElementById('assignmentsList');
        if (!listEl) return;

        setBadge('ERROR');

        listEl.innerHTML = `
            <div class="state-row">
                <p class="state-text">${escapeHtml(message)}</p>
                <button type="button" id="assignmentsRetry" class="reconnect-cta">RETRY</button>
            </div>
        `;

        const retry = document.getElementById('assignmentsRetry');
        if (retry) {
            retry.addEventListener('click', () => {
                listEl.innerHTML = '<div class="loading-text">Loading assignments...</div>';
                setBadge('LOADING…');
                loadAssignments();
            });
        }
    }

    function setBadge(text) {
        const badge = document.getElementById('assignmentCountBadge');
        if (badge) {
            badge.textContent = text;
        }
    }

    function escapeHtml(value) {
        if (APP.sanitize) return APP.sanitize(String(value || ''));
        // Fallback must still escape: jsArg() relies on this for onclick safety.
        return String(value || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }
})();
