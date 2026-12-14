// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('teacher')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires teacher role');
  }
})();

'use strict';

let attendanceRoster = [];
let attendanceSubmitting = false;
let attendanceConfirmArmed = false;
let attendanceLoading = false;

// Campus dates are IST calendar days (server: todayInIst in date.util.js,
// UTC+5:30). Device-local time reports yesterday before 05:30 IST on a
// UTC/western device, which would backdate the whole session by a day.
function istDateString() {
    return new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function isFutureIstDate(date) {
    return typeof date === 'string' && date.length === 10 && date > istDateString();
}

function clearAttendanceRoster() {
    attendanceRoster = [];
    attendanceConfirmArmed = false;
    const tbody = document.getElementById('studentsTableBody');
    if (tbody) tbody.innerHTML = '';
    const countEl = document.getElementById('studentCount');
    if (countEl) countEl.textContent = '';
    updateAttendanceCounts();
    const listSection = document.getElementById('studentsList');
    if (listSection) listSection.style.display = 'none';
}

document.addEventListener('DOMContentLoaded', () => {
    const dateInput = document.getElementById('attDate');
    if (dateInput) {
        dateInput.max = istDateString();
        if (!dateInput.value) dateInput.value = istDateString();
    }
    // Enter in the subject field must not reload the page mid-entry.
    const form = document.getElementById('attendanceForm');
    if (form) {
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            loadStudentsForAttendance();
        });
    }
    // The roster is only valid for the class it was loaded for; changing
    // department/year/section clears it instead of silently submitting the
    // old class under the new filters.
    ['dept', 'year', 'section'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('change', clearAttendanceRoster);
    });
    // Subject/date describe the session being saved, so changing either
    // only invalidates a pending "unmarked students" confirmation.
    ['subject', 'attDate'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('change', () => { attendanceConfirmArmed = false; });
    });
});

function attendanceAuthHeaders() {
    let token = '';
    try {
        token = (window.APP && APP.Storage && APP.Storage.get('accessToken')) || '';
    } catch (_) {}
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
}

function attendanceEscape(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ));
}

function attendanceToast(type, message, title) {
    if (window.Toast && typeof window.Toast.show === 'function') {
        window.Toast.show({ type, title, message });
    }
}

async function loadStudentsForAttendance() {
    if (attendanceLoading) return;

    const dept = document.getElementById('dept').value;
    const year = document.getElementById('year').value;
    const section = document.getElementById('section').value;
    const subject = document.getElementById('subject').value.trim();
    const date = document.getElementById('attDate').value;

    if (!dept || !year || !section || !subject || !date) {
        attendanceToast('warning', 'Select department, year, section, subject and date first.', 'Missing filters');
        return;
    }
    if (subject.length > 120) {
        attendanceToast('warning', 'Subject must be 120 characters or fewer.', 'Subject too long');
        return;
    }
    if (isFutureIstDate(date)) {
        attendanceToast('warning', 'Attendance date cannot be in the future.', 'Invalid date');
        return;
    }

    const loadBtn = document.getElementById('loadStudentsBtn');
    attendanceLoading = true;
    if (loadBtn) {
        loadBtn.disabled = true;
        loadBtn.dataset.originalText = loadBtn.textContent;
        loadBtn.textContent = 'Loading…';
    }

    const listSection = document.getElementById('studentsList');
    const tbody = document.getElementById('studentsTableBody');
    const studentCountEl = document.getElementById('studentCount');
    tbody.innerHTML = '<tr><td colspan="5" class="loading-text">Loading students...</td></tr>';
    listSection.style.display = '';
    attendanceRoster = [];
    attendanceConfirmArmed = false;
    if (studentCountEl) studentCountEl.textContent = '';
    updateAttendanceCounts();

    try {
        const resp = await fetch('/api/mobile/teacher/students', { headers: attendanceAuthHeaders() });
        const payload = await resp.json().catch(() => ({}));
        if (!resp.ok || !payload.success) {
            throw new Error(payload.message || `Request failed (${resp.status})`);
        }

        // Filters may have changed while the request was in flight; discard
        // a roster computed for a class that is no longer selected.
        const filtersChanged =
            document.getElementById('dept').value !== dept ||
            document.getElementById('year').value !== year ||
            document.getElementById('section').value !== section;
        if (filtersChanged) {
            tbody.innerHTML = '<tr><td colspan="5" class="loading-text">Filters changed — load students again.</td></tr>';
            listSection.scrollIntoView({ block: 'start' });
            return;
        }

        const all = Array.isArray(payload.data) ? payload.data : [];
        attendanceRoster = all.filter((s) =>
            String(s.department || '').toUpperCase() === dept.toUpperCase() &&
            String(s.year ?? '') === String(year) &&
            String(s.section || '').toUpperCase() === section.toUpperCase()
        );

        if (!attendanceRoster.length) {
            tbody.innerHTML = '<tr><td colspan="5" class="loading-text">No students found for this class</td></tr>';
        } else {
            tbody.innerHTML = attendanceRoster.map((s, i) => `
                <tr>
                    <td>${i + 1}</td>
                    <td>${attendanceEscape(s.registration_number || '-')}</td>
                    <td>${attendanceEscape(s.name || '-')}</td>
                    <td><input type="radio" name="att_status_${i}" value="present" aria-label="Present for ${attendanceEscape(s.name)}" onchange="updateAttendanceCounts()"></td>
                    <td><input type="radio" name="att_status_${i}" value="absent" aria-label="Absent for ${attendanceEscape(s.name)}" onchange="updateAttendanceCounts()"></td>
                </tr>
            `).join('');
        }
        if (studentCountEl) studentCountEl.textContent = attendanceRoster.length ? `(${attendanceRoster.length})` : '';
        updateAttendanceCounts();
        // On small screens the loaded list starts below the fold; bring it
        // into view so "Load Students" does not look like a no-op.
        listSection.scrollIntoView({ block: 'start' });
    } catch (err) {
        attendanceRoster = [];
        if (studentCountEl) studentCountEl.textContent = '';
        updateAttendanceCounts();
        tbody.innerHTML = `<tr><td colspan="5" class="loading-text">${attendanceEscape(err.message || 'Failed to load students')}</td></tr>`;
        attendanceToast('error', err.message || 'Failed to load students', 'Load failed');
    } finally {
        attendanceLoading = false;
        if (loadBtn) {
            loadBtn.disabled = false;
            loadBtn.textContent = loadBtn.dataset.originalText || 'Load Students';
        }
    }
}

function updateAttendanceCounts() {
    let present = 0;
    let absent = 0;
    for (let i = 0; i < attendanceRoster.length; i++) {
        const checked = document.querySelector(`input[name="att_status_${i}"]:checked`);
        if (checked && checked.value === 'present') present++;
        if (checked && checked.value === 'absent') absent++;
    }
    const presentEl = document.getElementById('presentCount');
    const absentEl = document.getElementById('absentCount');
    if (presentEl) presentEl.textContent = String(present);
    if (absentEl) absentEl.textContent = String(absent);
    attendanceConfirmArmed = false;
}

function setAllAttendance(status) {
    if (!attendanceRoster.length) {
        attendanceToast('warning', 'Load students first.', 'Nothing to mark');
        return;
    }
    for (let i = 0; i < attendanceRoster.length; i++) {
        const radio = document.querySelector(`input[name="att_status_${i}"][value="${status}"]`);
        if (radio) radio.checked = true;
    }
    updateAttendanceCounts();
}

function markAllPresent() {
    setAllAttendance('present');
}

function markAllAbsent() {
    setAllAttendance('absent');
}

function renderRecentSubmission({ subject, date, present, absent, saved }) {
    const wrap = document.getElementById('recentRecords');
    if (!wrap) return;
    const item = `
        <div class="record-item">
            <div class="record-info">
                <div class="record-title">${attendanceEscape(subject)}</div>
                <div class="record-meta">${attendanceEscape(date)} · Saved ${saved} student${saved === 1 ? '' : 's'}</div>
            </div>
            <div class="record-stats">
                <span class="stat-present">Present: ${present}</span>
                <span class="stat-absent">Absent: ${absent}</span>
            </div>
        </div>`;
    if (wrap.querySelector('.record-item')) {
        wrap.insertAdjacentHTML('afterbegin', item);
    } else {
        wrap.innerHTML = item;
    }
}

async function submitAttendance() {
    if (attendanceSubmitting) return;

    const submitBtn = document.querySelector('#studentsList .btn-success');
    if (!attendanceRoster.length) {
        attendanceToast('warning', 'Load students first.', 'Nothing to submit');
        return;
    }

    const subject = document.getElementById('subject').value.trim();
    const date = document.getElementById('attDate').value;
    if (!subject || !date) {
        attendanceToast('warning', 'Subject and date are required.', 'Missing fields');
        return;
    }
    if (subject.length > 120) {
        attendanceToast('warning', 'Subject must be 120 characters or fewer.', 'Subject too long');
        return;
    }
    if (isFutureIstDate(date)) {
        attendanceToast('warning', 'Attendance date cannot be in the future.', 'Invalid date');
        return;
    }

    const entries = [];
    let unmarked = 0;
    for (let i = 0; i < attendanceRoster.length; i++) {
        const checked = document.querySelector(`input[name="att_status_${i}"]:checked`);
        const studentId = attendanceRoster[i].id;
        if (checked && studentId !== undefined && studentId !== null && String(studentId) !== '') {
            entries.push({ student_id: String(studentId), status: checked.value });
        } else {
            unmarked++;
        }
    }

    if (!entries.length) {
        attendanceToast('warning', 'Mark at least one student before submitting.', 'Nothing selected');
        return;
    }

    if (unmarked > 0 && !attendanceConfirmArmed) {
        attendanceConfirmArmed = true;
        attendanceToast('warning', `${unmarked} student(s) left unmarked. Click Submit again to save the ${entries.length} marked entr${entries.length === 1 ? 'y' : 'ies'} only.`, 'Confirm submit');
        return;
    }

    attendanceSubmitting = true;
    // Freeze every action control (load, mark-all, reset, submit) while the
    // request is in flight: changing the roster or resetting mid-save made
    // the on-screen marks disagree with what was actually being saved.
    const actionButtons = document.querySelectorAll('#attendanceForm button, #studentsList button');
    actionButtons.forEach((btn) => { btn.disabled = true; });
    if (submitBtn) {
        submitBtn.dataset.originalText = submitBtn.textContent;
        submitBtn.textContent = 'Saving...';
    }

    // One request for the whole class: per-student requests would exhaust the
    // API rate limit after a couple of submissions.
    let saved = 0;
    let lastError = '';
    let savedEntries = [];
    try {
        const resp = await fetch('/api/attendance/mark-bulk', {
            method: 'POST',
            headers: attendanceAuthHeaders(),
            body: JSON.stringify({
                subject,
                date,
                records: entries.map((entry) => ({ student_id: entry.student_id, status: entry.status }))
            })
        });
        const payload = await resp.json().catch(() => ({}));
        const rejected = Array.isArray(payload.data?.rejected) ? payload.data.rejected : [];
        if (rejected.length) {
            lastError = rejected[0].error || 'some students could not be saved';
        }
        if (!resp.ok || payload.success === false) {
            throw new Error((rejected[0] && rejected[0].error) || payload.message || payload.error || `Request failed (${resp.status})`);
        }
        saved = payload.data?.marked ?? 0;
        const rejectedIds = new Set(rejected.map((item) => String(item.student_id)));
        savedEntries = entries.filter((entry) => !rejectedIds.has(String(entry.student_id)));
    } catch (err) {
        if (!lastError) lastError = err.message;
    }

    attendanceSubmitting = false;
    actionButtons.forEach((btn) => { btn.disabled = false; });
    if (submitBtn) {
        submitBtn.textContent = submitBtn.dataset.originalText || 'Submit Attendance';
    }

    if (saved > 0) {
        const presentSaved = savedEntries.filter((entry) => entry.status === 'present').length;
        renderRecentSubmission({
            subject,
            date,
            present: presentSaved,
            absent: savedEntries.length - presentSaved,
            saved
        });
    }

    if (saved === entries.length) {
        attendanceToast('success', `Attendance saved for ${saved} student${saved === 1 ? '' : 's'}.`, 'Submitted');
        resetForm();
    } else {
        attendanceToast('error', `Saved ${saved}/${entries.length}. Last error: ${lastError || 'unknown'}`, 'Incomplete');
    }
}

function resetForm() {
    attendanceRoster = [];
    attendanceConfirmArmed = false;
    attendanceSubmitting = false;
    const form = document.getElementById('attendanceForm');
    if (form) form.reset();
    const dateInput = document.getElementById('attDate');
    if (dateInput) {
        dateInput.max = istDateString();
        dateInput.value = istDateString();
    }
    const tbody = document.getElementById('studentsTableBody');
    if (tbody) tbody.innerHTML = '';
    const countEl = document.getElementById('studentCount');
    if (countEl) countEl.textContent = '';
    updateAttendanceCounts();
    const listSection = document.getElementById('studentsList');
    if (listSection) listSection.style.display = 'none';
    // Hiding the list drops focus from the (now hidden) Submit/Reset button;
    // move it to the next logical control instead of losing it to <body>.
    const loadBtn = document.getElementById('loadStudentsBtn');
    if (loadBtn) loadBtn.focus();
}
