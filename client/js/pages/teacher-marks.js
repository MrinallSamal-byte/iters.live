// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('teacher')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires teacher role');
  }
})();

'use strict';

let marksRoster = [];
let marksSubmitting = false;
// Bumped whenever the loaded roster becomes stale (class/max changed, reset),
// so an in-flight students fetch cannot repopulate the table afterwards.
let marksLoadSeq = 0;
let fieldErrorSeq = 0;

function invalidateMarksRoster(showToastNote) {
    marksLoadSeq += 1;
    marksRoster = [];
    const tbody = document.getElementById('studentsTableBody');
    if (tbody) tbody.innerHTML = '';
    const countEl = document.getElementById('studentCount');
    if (countEl) countEl.textContent = '';
    const maxDisplay = document.getElementById('maxMarksDisplay');
    if (maxDisplay) maxDisplay.textContent = '--';
    const listSection = document.getElementById('studentsList');
    if (listSection) listSection.style.display = 'none';
    updateMarksSummary();
    if (showToastNote) {
        marksToast('info', 'Class or max marks changed. Load students again before entering marks.', 'Roster cleared');
    }
}

document.addEventListener('DOMContentLoaded', () => {
    const csvInput = document.getElementById('csvFileInput');
    if (csvInput) {
        csvInput.addEventListener('change', () => {
            const file = csvInput.files && csvInput.files[0];
            if (file) parseMarksCsv(file);
            csvInput.value = '';
        });
    }
    // The roster is bound to the class + max marks it was loaded for. Changing
    // any of them afterwards must not leave marks submittable against the old
    // class (the bulk payload carries no class, the server trusts student ids).
    ['dept', 'year', 'section', 'maxMarks'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener('change', () => {
                const listSection = document.getElementById('studentsList');
                const rosterVisible = listSection && listSection.style.display !== 'none';
                if (marksRoster.length || rosterVisible) invalidateMarksRoster(true);
            });
        }
    });
    const passingEl = document.getElementById('passingMarks');
    if (passingEl) {
        passingEl.addEventListener('input', () => updateMarksSummary());
        passingEl.addEventListener('change', () => updateMarksSummary());
    }
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') closeCsvModal();
    });
});

function marksAuthHeaders() {
    let token = '';
    try {
        token = (window.APP && APP.Storage && APP.Storage.get('accessToken')) || '';
    } catch (_) {}
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
}

function marksEscape(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ));
}

function marksToast(type, message, title) {
    if (window.Toast && typeof window.Toast.show === 'function') {
        window.Toast.show({ type, title, message });
    }
}

const MONO_ERROR_STYLE = 'font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.75rem; color: var(--danger, #ff6b6b); margin-top: 0.25rem; word-break: break-word;';

function setFieldError(inputEl, message) {
    if (!inputEl || !inputEl.parentElement) return;
    clearFieldError(inputEl);
    const err = document.createElement('div');
    err.className = 'field-mono-error';
    err.id = inputEl.id ? `${inputEl.id}-error` : `field-error-${++fieldErrorSeq}`;
    err.setAttribute('style', MONO_ERROR_STYLE);
    err.setAttribute('role', 'alert');
    err.textContent = message;
    inputEl.insertAdjacentElement('afterend', err);
    inputEl.setAttribute('aria-invalid', 'true');
    const describedBy = (inputEl.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
    if (!describedBy.includes(err.id)) describedBy.push(err.id);
    inputEl.setAttribute('aria-describedby', describedBy.join(' '));
    inputEl.addEventListener('input', () => clearFieldError(inputEl), { once: true });
    inputEl.addEventListener('change', () => clearFieldError(inputEl), { once: true });
}

function clearFieldError(inputEl) {
    if (!inputEl || !inputEl.parentElement) return;
    const existing = inputEl.parentElement.querySelector('.field-mono-error');
    if (!existing) return;
    const errorId = existing.id;
    existing.remove();
    const describedBy = (inputEl.getAttribute('aria-describedby') || '')
        .split(/\s+/)
        .filter((id) => id && id !== errorId);
    if (describedBy.length) inputEl.setAttribute('aria-describedby', describedBy.join(' '));
    else inputEl.removeAttribute('aria-describedby');
    inputEl.removeAttribute('aria-invalid');
}

async function loadStudentsForMarks() {
    const examType = document.getElementById('examType').value;
    const subject = document.getElementById('subject').value.trim();
    const maxMarks = Number(document.getElementById('maxMarks').value);
    const passingMarks = Number(document.getElementById('passingMarks').value);
    const dept = document.getElementById('dept').value;
    const year = document.getElementById('year').value;
    const section = document.getElementById('section').value;

    let valid = true;
    if (!examType) { setFieldError(document.getElementById('examType'), 'Select an exam type'); valid = false; }
    if (!subject) { setFieldError(document.getElementById('subject'), 'Subject is required'); valid = false; }
    if (!Number.isFinite(maxMarks) || !Number.isInteger(maxMarks) || maxMarks < 1) { setFieldError(document.getElementById('maxMarks'), 'Max marks must be a whole number of at least 1'); valid = false; }
    if (!Number.isFinite(passingMarks) || passingMarks < 1) { setFieldError(document.getElementById('passingMarks'), 'Passing marks must be at least 1'); valid = false; }
    else if (Number.isFinite(maxMarks) && passingMarks > maxMarks) { setFieldError(document.getElementById('passingMarks'), 'Passing marks cannot exceed max marks'); valid = false; }
    if (!dept) { setFieldError(document.getElementById('dept'), 'Department is required'); valid = false; }
    if (!year) { setFieldError(document.getElementById('year'), 'Year is required'); valid = false; }
    if (!section) { setFieldError(document.getElementById('section'), 'Section is required'); valid = false; }
    if (!valid) return;

    const listSection = document.getElementById('studentsList');
    const tbody = document.getElementById('studentsTableBody');
    const loadSeq = ++marksLoadSeq;
    tbody.innerHTML = `<tr><td colspan="5" class="loading-text">Loading students...</td></tr>`;
    listSection.style.display = '';
    marksRoster = [];
    updateMarksSummary();

    try {
        const resp = await fetch('/api/mobile/teacher/students', { headers: marksAuthHeaders() });
        const payload = await resp.json().catch(() => ({}));
        if (loadSeq !== marksLoadSeq) return;
        if (!resp.ok || !payload.success) {
            throw new Error(payload.message || `Request failed (${resp.status})`);
        }

        const all = Array.isArray(payload.data) ? payload.data : [];
        marksRoster = all.filter((s) =>
            String(s.department || '').toUpperCase() === dept.toUpperCase() &&
            String(s.year ?? '') === String(year) &&
            String(s.section || '').toUpperCase() === section.toUpperCase()
        );

        const maxDisplay = document.getElementById('maxMarksDisplay');
        if (maxDisplay) maxDisplay.textContent = String(maxMarks);

        if (!marksRoster.length) {
            tbody.innerHTML = '<tr><td colspan="5" class="loading-text">No students found for this class</td></tr>';
        } else {
            tbody.innerHTML = marksRoster.map((s, i) => `
                <tr>
                    <td>${i + 1}</td>
                    <td>${marksEscape(s.registration_number || '-')}</td>
                    <td>${marksEscape(s.name || '-')}</td>
                    <td><input type="number" class="marks-input" min="0" max="${maxMarks}" step="0.1" inputmode="decimal" data-index="${i}" aria-label="Marks for ${marksEscape(s.name)}" oninput="onMarksInput(${i})"></td>
                    <td id="marks_status_${i}"><span style="color: var(--text-secondary);">Not entered</span></td>
                </tr>
            `).join('');
        }
        document.getElementById('studentCount').textContent = marksRoster.length ? `(${marksRoster.length})` : '';
        updateMarksSummary();
    } catch (err) {
        if (loadSeq !== marksLoadSeq) return;
        marksRoster = [];
        document.getElementById('studentCount').textContent = '';
        tbody.innerHTML = `<tr><td colspan="5" class="loading-text marks-state-error">Couldn't load students: ${marksEscape(err.message || 'Failed to load students')}</td></tr>`;
        updateMarksSummary();
        marksToast('error', err.message || 'Failed to load students', 'Load failed');
    }
}

function getMarksConfig() {
    return {
        maxMarks: Number(document.getElementById('maxMarks').value),
        passingMarks: Number(document.getElementById('passingMarks').value)
    };
}

function onMarksInput(index) {
    const input = document.querySelector(`input.marks-input[data-index="${index}"]`);
    const statusCell = document.getElementById(`marks_status_${index}`);
    if (!input || !statusCell) return;
    recalcMarksRow(input, statusCell);
    updateMarksSummary();
}

function recalcMarksRow(input, statusCell) {
    const { maxMarks, passingMarks } = getMarksConfig();
    const raw = input.value.trim();
    input.classList.remove('pass', 'fail');
    input.removeAttribute('aria-invalid');

    if (raw === '') {
        statusCell.innerHTML = '<span style="color: var(--text-secondary);">Not entered</span>';
        return null;
    }

    // A cleared/invalid max must never read as "any mark passes": the config
    // is required (and revalidated on submit) before a value is acceptable.
    if (!Number.isFinite(maxMarks) || !Number.isInteger(maxMarks) || maxMarks < 1) {
        input.setAttribute('aria-invalid', 'true');
        statusCell.innerHTML = `<span style="${MONO_ERROR_STYLE}">ERR: set a whole-number max marks first</span>`;
        return null;
    }

    const value = Number(raw);
    // The bulk endpoint also rejects marks with more than one decimal place.
    if (!Number.isFinite(value) || value < 0 || value > maxMarks || Math.abs(value * 10 - Math.round(value * 10)) > 1e-6) {
        input.setAttribute('aria-invalid', 'true');
        statusCell.innerHTML = `<span style="${MONO_ERROR_STYLE}">ERR: enter 0-${maxMarks} (max 1 decimal)</span>`;
        return null;
    }

    // The mark itself is entered, but pass/fail is unknown until a valid pass
    // mark exists. Never default to Pass (the old code did when the field was
    // cleared after loading the roster).
    if (!Number.isFinite(passingMarks) || passingMarks < 0) {
        statusCell.innerHTML = '<span style="color: var(--text-secondary);">Pass mark not set</span>';
        return value;
    }

    const passed = value >= passingMarks;
    input.classList.add(passed ? 'pass' : 'fail');
    statusCell.innerHTML = passed
        ? '<span class="status-badge pass">Pass</span>'
        : '<span class="status-badge fail">Fail</span>';
    return value;
}

function collectEnteredMarks() {
    const rows = [];
    document.querySelectorAll('input.marks-input[data-index]').forEach((input) => {
        const index = Number(input.dataset.index);
        const statusCell = document.getElementById(`marks_status_${index}`);
        const value = recalcMarksRow(input, statusCell);
        if (value !== null && marksRoster[index]) {
            rows.push({ student: marksRoster[index], marks: value });
        }
    });
    return rows;
}

function updateMarksSummary() {
    const entered = collectEnteredMarks();
    const { maxMarks, passingMarks } = getMarksConfig();
    const passingValid = Number.isFinite(passingMarks) && passingMarks >= 0;
    const passed = passingValid ? entered.filter((r) => r.marks >= passingMarks) : [];

    const passedEl = document.getElementById('passedCount');
    const failedEl = document.getElementById('failedCount');
    const avgEl = document.getElementById('avgMarks');
    // "0" would claim a real zero average / zero passes. No entered marks (or
    // no valid pass mark to judge against) is unknown, shown as "--".
    if (passedEl) passedEl.textContent = entered.length && passingValid ? String(passed.length) : '--';
    if (failedEl) failedEl.textContent = entered.length && passingValid ? String(entered.length - passed.length) : '--';
    const avg = entered.length
        ? (entered.reduce((sum, r) => sum + r.marks, 0) / entered.length).toFixed(2)
        : null;
    if (avgEl) avgEl.textContent = avg === null ? '--' : String(avg);

    // Top quick stats describe this entry session only (there is no semester
    // aggregate behind them); keep them wired to the same entered marks.
    const marksEnteredEl = document.getElementById('marksEntered');
    const classAvgEl = document.getElementById('classAvg');
    const pendingEl = document.getElementById('pending');
    const passPercentageEl = document.getElementById('passPercentage');
    if (marksEnteredEl) marksEnteredEl.textContent = marksRoster.length ? String(entered.length) : '--';
    if (classAvgEl) classAvgEl.textContent = avg === null ? '--' : String(avg);
    if (pendingEl) pendingEl.textContent = marksRoster.length ? String(marksRoster.length - entered.length) : '--';
    if (passPercentageEl) {
        passPercentageEl.textContent = entered.length && passingValid
            ? `${Math.round((passed.length / entered.length) * 100)}%`
            : '--';
    }

    const buckets = [
        { fill: 'gradeA', count: 'countA', min: 90 },
        { fill: 'gradeB', count: 'countB', min: 80 },
        { fill: 'gradeC', count: 'countC', min: 70 },
        { fill: 'gradeD', count: 'countD', min: 60 },
        { fill: 'gradeE', count: 'countE', min: 50 },
        { fill: 'gradeF', count: 'countF', min: -1 }
    ];
    const counts = buckets.map(() => 0);
    entered.forEach((r) => {
        const pct = maxMarks > 0 ? (r.marks / maxMarks) * 100 : 0;
        const idx = buckets.findIndex((b) => pct >= b.min);
        counts[idx === -1 ? buckets.length - 1 : idx]++;
    });
    buckets.forEach((b, i) => {
        const fill = document.getElementById(b.fill);
        const count = document.getElementById(b.count);
        const pct = entered.length ? Math.round((counts[i] / entered.length) * 100) : 0;
        if (fill) {
            fill.style.width = `${pct}%`;
            fill.setAttribute('aria-valuenow', String(pct));
        }
        if (count) count.textContent = String(counts[i]);
    });
}

function autoCalculateGrade() {
    updateMarksSummary();
    marksToast('info', 'Grades recalculated from entered marks.', 'Recalculated');
}

async function submitMarks() {
    if (marksSubmitting) return;

    const examType = document.getElementById('examType').value;
    const subject = document.getElementById('subject').value.trim();
    const maxMarks = Number(document.getElementById('maxMarks').value);

    let valid = true;
    if (!examType) { setFieldError(document.getElementById('examType'), 'Select an exam type'); valid = false; }
    if (!subject) { setFieldError(document.getElementById('subject'), 'Subject is required'); valid = false; }
    if (!Number.isFinite(maxMarks) || !Number.isInteger(maxMarks) || maxMarks < 1) { setFieldError(document.getElementById('maxMarks'), 'Max marks must be a whole number of at least 1'); valid = false; }
    if (!marksRoster.length) {
        marksToast('warning', 'Load students and enter marks first.', 'Nothing to upload');
        return;
    }
    if (!valid) return;

    const entries = [];
    let invalidCount = 0;
    document.querySelectorAll('input.marks-input[data-index]').forEach((input) => {
        const index = Number(input.dataset.index);
        const statusCell = document.getElementById(`marks_status_${index}`);
        const value = recalcMarksRow(input, statusCell);
        if (value === null) {
            if (input.value.trim() !== '') invalidCount++;
        } else if (marksRoster[index]) {
            entries.push({ student_id: String(marksRoster[index].id), marks_obtained: value });
        }
    });

    if (!entries.length) {
        marksToast('warning', invalidCount ? `${invalidCount} invalid mark(s) highlighted.` : 'Enter at least one mark.', 'Nothing to upload');
        return;
    }
    if (invalidCount) {
        marksToast('warning', `${invalidCount} invalid mark(s) highlighted. Fix them or clear the fields.`, 'Fix errors');
        return;
    }
    // Mirrors the bulk endpoint's hard batch limit: fail here with a clear
    // message instead of a whole-batch 400 after the request.
    if (entries.length > 200) {
        marksToast('error', 'A single bulk upload cannot exceed 200 records. Upload in smaller batches.', 'Too many records');
        return;
    }

    const submitBtn = document.querySelector('#studentsList .btn-success');
    marksSubmitting = true;
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.dataset.originalText = submitBtn.textContent;
        submitBtn.textContent = 'Uploading...';
    }

    let uploaded = 0;
    let lastError = '';
    let rejectedDetails = [];
    try {
        const resp = await fetch('/api/marks/upload-bulk', {
            method: 'POST',
            headers: marksAuthHeaders(),
            body: JSON.stringify({
                subject,
                exam_type: examType,
                total_marks: maxMarks,
                exam_date: localDateString(),
                records: entries
            })
        });
        const payload = await resp.json().catch(() => ({}));
        if (!resp.ok || !payload.success) {
            throw new Error(payload.message || payload.error || `Request failed (${resp.status})`);
        }
        uploaded = Number(payload.data?.marked) || 0;
        const rejected = Array.isArray(payload.data?.rejected) ? payload.data.rejected : [];
        if (rejected.length) {
            // The bulk endpoint reports every rejection as {student_id, error}.
            // Surface each one against its roster row (and name it in the
            // toast) instead of keeping only the first error string.
            const rosterById = new Map(marksRoster.map((s, i) => [String(s.id), { student: s, index: i }]));
            rejectedDetails = rejected.map((row) => {
                const found = rosterById.get(String(row?.student_id ?? ''));
                const errorText = String(row?.error || 'Rejected by server');
                if (found) {
                    const input = document.querySelector(`input.marks-input[data-index="${found.index}"]`);
                    const statusCell = document.getElementById(`marks_status_${found.index}`);
                    if (input) input.setAttribute('aria-invalid', 'true');
                    if (statusCell) statusCell.innerHTML = `<span style="${MONO_ERROR_STYLE}">${marksEscape(errorText)}</span>`;
                }
                const label = found
                    ? `${found.student.name || 'Student'} (${found.student.registration_number || row.student_id})`
                    : String(row?.student_id ?? 'unknown student');
                return `${label}: ${errorText}`;
            });
        }
    } catch (err) {
        lastError = err.message;
    }

    marksSubmitting = false;
    if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = submitBtn.dataset.originalText || 'Submit Marks';
    }

    const rejectedSummary = rejectedDetails.length
        ? `${rejectedDetails.slice(0, 3).join(' · ')}${rejectedDetails.length > 3 ? ` · +${rejectedDetails.length - 3} more` : ''}`
        : '';

    if (uploaded > 0 && !rejectedDetails.length) {
        marksToast('success', `Uploaded marks for ${uploaded} student${uploaded === 1 ? '' : 's'}.`, 'Submitted');
        resetForm();
    } else if (uploaded > 0) {
        marksToast('warning', `Uploaded ${uploaded}/${entries.length}. ${rejectedDetails.length} rejected — ${rejectedSummary}`, 'Partial Upload');
    } else if (rejectedDetails.length) {
        marksToast('error', `Upload failed. ${rejectedDetails.length} rejected: ${rejectedSummary}`, 'Failed');
    } else {
        marksToast('error', `Upload failed: ${lastError || 'unknown error'}`, 'Failed');
    }
}

function importCSV() {
    const modal = document.getElementById('csvModal');
    if (!modal) return;
    modal.style.display = 'flex';
    const closeBtn = modal.querySelector('.modal-close');
    if (closeBtn) closeBtn.focus();
}

function closeCsvModal() {
    const modal = document.getElementById('csvModal');
    if (!modal) return;
    const wasOpen = modal.style.display === 'flex';
    modal.style.display = 'none';
    if (wasOpen) {
        const importBtn = document.getElementById('importCsvBtn');
        if (importBtn) importBtn.focus();
    }
}

function localDateString(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function parseCsvLine(line) {
    const result = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') {
                current += '"';
                i += 1;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === ',' && !inQuotes) {
            result.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    result.push(current.trim());
    return result;
}

function parseMarksCsv(file) {
    const reader = new FileReader();
    reader.onload = () => {
        if (!marksRoster.length) {
            marksToast('warning', 'Load students for a class first, then import the CSV against that roster.', 'CSV import');
            return;
        }
        // Strip a UTF-8 BOM (common in spreadsheet exports) or the first
        // registration number would never match the roster.
        const lines = String(reader.result || '').replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        const regToMark = new Map();
        lines.forEach((line, i) => {
            const cols = parseCsvLine(line);
            if (i === 0 && /[^0-9.,-]/.test(cols[cols.length - 1] || '')) return;
            if (cols.length >= 2 && cols[0]) regToMark.set(cols[0].toUpperCase(), cols[1]);
        });

        let applied = 0;
        let invalidApplied = 0;
        marksRoster.forEach((s, i) => {
            const reg = String(s.registration_number || '').toUpperCase();
            const input = document.querySelector(`input.marks-input[data-index="${i}"]`);
            const statusCell = document.getElementById(`marks_status_${i}`);
            if (regToMark.has(reg) && input && statusCell) {
                input.value = regToMark.get(reg);
                if (recalcMarksRow(input, statusCell) !== null) applied++;
                else invalidApplied++;
            }
        });
        updateMarksSummary();
        closeCsvModal();
        if (applied) {
            marksToast('success', `${applied} valid row(s) applied.${invalidApplied ? ` ${invalidApplied} matched row(s) had invalid marks and are highlighted.` : ''}`, 'CSV import');
        } else if (invalidApplied) {
            marksToast('warning', `${invalidApplied} matched row(s) had invalid marks — fix or clear them.`, 'CSV import');
        } else {
            marksToast('warning', 'No rows matched loaded students.', 'CSV import');
        }
    };
    reader.onerror = () => marksToast('error', 'Could not read the CSV file.', 'CSV import');
    reader.readAsText(file);
}

function safeCsvCell(value) {
    const text = String(value ?? '');
    const neutralized = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return /[",\n]/.test(neutralized) ? `"${neutralized.replace(/"/g, '""')}"` : neutralized;
}

function downloadTemplate() {
    const rows = ['registration_number,marks'];
    marksRoster.forEach((s) => rows.push(`${safeCsvCell(s.registration_number || '')},`));
    const blob = new Blob([rows.join('\n')], { type: 'text/csv' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'marks-template.csv';
    link.click();
    URL.revokeObjectURL(link.href);
}

function resetForm() {
    marksLoadSeq += 1;
    marksRoster = [];
    marksSubmitting = false;
    const form = document.getElementById('marksForm');
    if (form) form.reset();
    const tbody = document.getElementById('studentsTableBody');
    if (tbody) tbody.innerHTML = '';
    const countEl = document.getElementById('studentCount');
    if (countEl) countEl.textContent = '';
    const maxDisplay = document.getElementById('maxMarksDisplay');
    if (maxDisplay) maxDisplay.textContent = '--';
    updateMarksSummary();
    closeCsvModal();
    const listSection = document.getElementById('studentsList');
    if (listSection) listSection.style.display = 'none';
}
