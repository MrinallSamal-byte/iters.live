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

    const LABEL_ALIASES = {
        registrationCode: ['registrationcode'],
        examDescription: ['examdescription'],
        examCode: ['examcode']
    };

    let currentUser = APP.Storage.get('user') || null;
    let currentSnapshot = null;
    // Dual-source state: the SOA snapshot and the official uploaded admit
    // card are fetched independently and combined by renderState() once
    // both settle. Each side is 'found' | 'none' | 'error' (404 = 'none').
    let soaState = 'loading';
    let officialState = 'loading';
    let officialCard = null;
    let currentSelections = {
        registrationCode: null,
        examDescription: null,
        examCode: null
    };

    document.addEventListener('DOMContentLoaded', init);

    async function init() {
        // Buttons/selects start disabled in the HTML, so attaching the
        // listeners up front cannot open a dead-click window.
        setupEventListeners();
        // Fetch both sources independently; the combined status and button
        // state is rendered once, after both have settled.
        await Promise.all([loadSnapshot(), loadOfficialCard()]);
        renderState();
    }

    async function loadSnapshot() {
        try {
            const response = await APP.API.get('/soa/me');
            currentSnapshot = response?.data || null;
            populateStudentInfo(currentSnapshot?.profile || {});

            const admitSection = currentSnapshot?.raw?.sections?.admitCard || null;
            soaState = admitSection ? 'found' : 'none';
            currentSelections = extractSelections(admitSection);
            populateSelect('registrationCode', currentSelections.registrationCode, 'Select registration code');
            populateSelect('examDescription', currentSelections.examDescription, 'Select exam description');
            populateSelect('examCode', currentSelections.examCode, 'Select exam code');
        } catch (error) {
            console.error('Failed to load admit-card snapshot:', error);
            soaState = isNotFound(error) ? 'none' : 'error';
            populateStudentInfo({});
            populateSelect('registrationCode', null, 'Select registration code');
            populateSelect('examDescription', null, 'Select exam description');
            populateSelect('examCode', null, 'Select exam code');
        }
    }

    async function loadOfficialCard() {
        // The access gate (canAccessAdmitCard) compares the token subject to
        // the :student_id param, so a student must pass their own user doc
        // id — a registration number would 403 for self even though the
        // file finder also matches admitcard-<registration_number> files.
        const studentId = currentUser?.id || currentUser?.uid || null;
        if (!hasText(studentId)) {
            officialState = 'error';
            console.error('Failed to load official admit card: no current user id');
            return;
        }

        try {
            const response = await APP.API.get(`/admitcard/${encodeURIComponent(String(studentId))}`);
            const payload = response?.data || null;
            if (!payload) {
                officialState = 'error';
                return;
            }

            officialCard = {
                ...payload,
                // Never trust the server-supplied download URL: a prefix
                // check is bypassable via dot-dot path segments, and the
                // Bearer token would then be sent to that other path.
                // Always rebuild the confirmed endpoint shape from our
                // own id; the server generates the same shape and gates
                // it with canAccessAdmitCard anyway.
                download_url: `/api/admitcard/${encodeURIComponent(String(studentId))}/download`
            };
            officialState = 'found';
        } catch (error) {
            officialCard = null;
            // 404 (no record and no file on the server) is a silent 'none';
            // network/server failures are the 'error' side of the combined
            // state. APP.API errors carry .status (main.js request()).
            officialState = isNotFound(error) ? 'none' : 'error';
            if (officialState === 'error') {
                console.error('Failed to load official admit card:', error);
            }
        }
    }

    function renderState() {
        const soaHasCard = soaState === 'found';
        updateDownloadState(soaHasCard, soaState === 'error' ? 'Admit Card Unavailable' : undefined);

        if (officialState === 'found' && officialCard) {
            renderOfficialCard(officialCard);
        } else {
            hideOfficialCard();
        }

        if (officialState === 'found') {
            if (soaHasCard) {
                setStatus('Your official admit card is available above. Your saved SOA portal snapshot (HTML) is also ready to download.');
            } else if (soaState === 'error') {
                setStatus('Your official admit card is available above. Your saved SOA portal snapshot could not be loaded.');
            } else {
                setStatus('Your official admit card is available above. No saved SOA portal snapshot is available yet.');
            }
            return;
        }

        if (soaHasCard) {
            setStatus('Your saved SOA portal snapshot is ready to download.');
            return;
        }

        // Error state only when BOTH sources failed with network/server
        // errors. Every other empty combination (including official 404
        // with a failed SOA fetch) is the generic no-card state.
        if (officialState === 'error' && soaState === 'error') {
            setStatus('Could not load your admit card data. Please reload the page to try again.');
            if (typeof Toast !== 'undefined') {
                Toast.error('Failed to load admit-card data', 'Error');
            }
            return;
        }

        const noneMessage = 'No admit card available yet. If an official admit card is issued for you, it will appear here.';
        setStatus(noneMessage);
        if (typeof Toast !== 'undefined') {
            Toast.warning(noneMessage, 'Unavailable');
        }
    }

    function renderOfficialCard(payload) {
        const section = document.getElementById('officialAdmitCardSection');
        const downloadBtn = document.getElementById('officialDownloadBtn');
        if (!section || !downloadBtn) return;

        // Metadata is server-supplied text: write it via textContent only.
        setTextContent('officialExamName', payload.exam_name || '--');
        setTextContent('officialExamCode', payload.exam_code || '--');
        setTextContent('officialExamDate', hasText(payload.exam_date) ? String(payload.exam_date) : '--');
        setTextContent('officialFileName', payload.file_name || '--');

        section.hidden = false;
        downloadBtn.disabled = false;
        downloadBtn.textContent = 'Download official admit card';
    }

    function hideOfficialCard() {
        const section = document.getElementById('officialAdmitCardSection');
        if (section) section.hidden = true;
        const downloadBtn = document.getElementById('officialDownloadBtn');
        if (downloadBtn) downloadBtn.disabled = true;
    }

    function setTextContent(id, value) {
        const element = document.getElementById(id);
        if (element) {
            element.textContent = value;
        }
    }

    function populateStudentInfo(profile) {
        const storedUser = currentUser || {};
        const fields = {
            enrollmentNo: profile.enrollmentNumber || storedUser.enrollment_number || profile.registrationNumber || storedUser.registration_number || '--',
            studentNameDisplay: profile.studentName || storedUser.name || 'Student',
            program: profile.program || '--',
            branch: profile.branch || storedUser.department || '--',
            semester: profile.semester || storedUser.semester || '--',
            academicYear: profile.academicYear || '--'
        };

        Object.entries(fields).forEach(([id, value]) => {
            const element = document.getElementById(id);
            if (element) {
                element.textContent = value;
            }
        });
    }

    function extractSelections(section) {
        if (!section) {
            return {
                registrationCode: null,
                examDescription: null,
                examCode: null
            };
        }

        const fields = section.fields || {};
        const pageText = String(section.pageText || '');

        return {
            registrationCode: extractValue(fields, pageText, LABEL_ALIASES.registrationCode),
            examDescription: extractValue(fields, pageText, LABEL_ALIASES.examDescription),
            examCode: extractValue(fields, pageText, LABEL_ALIASES.examCode)
        };
    }

    function extractValue(fields, pageText, aliases) {
        const match = Object.entries(fields).find(([label, value]) => {
            return aliases.includes(normalizeLabel(label)) && hasText(value);
        });

        if (match) {
            return String(match[1]).trim();
        }

        const lines = pageText.split(/\n+/).map((line) => line.trim()).filter(Boolean);
        for (let index = 0; index < lines.length; index += 1) {
            const normalized = normalizeLabel(lines[index]);
            if (!aliases.includes(normalized)) continue;
            const nextLine = lines[index + 1];
            if (hasText(nextLine)) {
                return nextLine.trim();
            }
        }

        return null;
    }

    function populateSelect(id, value, placeholder) {
        const select = document.getElementById(id);
        if (!select) return;

        select.innerHTML = `<option value="">${escapeHtml(placeholder)}</option>`;

        if (hasText(value)) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = value;
            option.selected = true;
            select.appendChild(option);
            select.disabled = false;
            return;
        }

        select.disabled = true;
    }

    function updateDownloadState(enabled, disabledLabel) {
        const downloadBtn = document.getElementById('downloadBtn');
        if (!downloadBtn) return;

        downloadBtn.disabled = !enabled;
        downloadBtn.textContent = enabled
            ? 'Download SOA portal snapshot (HTML)'
            : (disabledLabel || 'No Saved Admit Snapshot');
    }

    function setStatus(message) {
        const status = document.getElementById('admitCardStatus');
        if (status) {
            status.textContent = message;
        }
    }

    function setupEventListeners() {
        const downloadBtn = document.getElementById('downloadBtn');
        if (downloadBtn) {
            downloadBtn.addEventListener('click', handleDownload);
        }
        const officialDownloadBtn = document.getElementById('officialDownloadBtn');
        if (officialDownloadBtn) {
            officialDownloadBtn.addEventListener('click', handleOfficialDownload);
        }
    }

    async function handleDownload() {
        const admitSection = currentSnapshot?.raw?.sections?.admitCard || null;
        if (!admitSection) {
            if (typeof Toast !== 'undefined') {
                Toast.warning('No saved SOA portal snapshot is available to download.', 'Unavailable');
            }
            return;
        }

        const registrationCode = document.getElementById('registrationCode')?.value || currentSelections.registrationCode;
        const examDescription = document.getElementById('examDescription')?.value || currentSelections.examDescription;
        const examCode = document.getElementById('examCode')?.value || currentSelections.examCode;

        const originalText = document.getElementById('downloadBtn')?.textContent || 'Download';
        updateBusyState(true, 'Preparing snapshot...');

        try {
            const html = buildSnapshotHtml({
                profile: currentSnapshot?.profile || {},
                registrationCode,
                examDescription,
                examCode,
                section: admitSection
            });

            const filename = `saved-soa-admit-card-${sanitizeFilePart(currentSnapshot?.profile?.registrationNumber || 'student')}.html`;
            const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = filename;
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);

            if (typeof Toast !== 'undefined') {
                Toast.success('SOA portal snapshot downloaded successfully.', 'Success');
            }
        } catch (error) {
            console.error('Error downloading admit-card snapshot:', error);
            if (typeof Toast !== 'undefined') {
                Toast.error('Failed to download the SOA portal snapshot.', 'Error');
            }
        } finally {
            updateBusyState(false, originalText);
        }
    }

    async function handleOfficialDownload() {
        const downloadBtn = document.getElementById('officialDownloadBtn');
        if (!downloadBtn || !officialCard?.download_url) {
            return;
        }

        const originalText = downloadBtn.textContent || 'Download official admit card';
        downloadBtn.disabled = true;
        downloadBtn.textContent = 'Preparing download…';

        try {
            if (typeof APP.downloadWithAuth !== 'function') {
                throw new Error('Authenticated download is unavailable');
            }
            // AUTH_DOWNLOAD_PATTERN (main.js) does not cover /api/admitcard/*,
            // so a plain anchor would 401: fetch explicitly with the Bearer
            // token via APP.downloadWithAuth(url, fallbackName).
            const fallbackName = hasText(officialCard.file_name)
                ? (String(officialCard.file_name).split(/[\\/]/).pop() || 'official-admit-card')
                : 'official-admit-card';
            const apiBase = String((typeof APP !== 'undefined' && APP.API_URL) || '/api').replace(/\/+$/, '');
            const rawDownloadUrl = String(officialCard.download_url);
            const downloadUrl = rawDownloadUrl.startsWith('/api/') ? `${apiBase}${rawDownloadUrl.slice(4)}` : rawDownloadUrl;
            await APP.downloadWithAuth(downloadUrl, fallbackName);

            if (typeof Toast !== 'undefined') {
                Toast.success('Official admit card downloaded successfully.', 'Success');
            }
        } catch (error) {
            console.error('Error downloading official admit card:', error);
            if (typeof Toast !== 'undefined') {
                Toast.error('Failed to download your official admit card. Please try again.', 'Error');
            }
        } finally {
            downloadBtn.disabled = false;
            downloadBtn.textContent = originalText;
        }
    }

    function buildSnapshotHtml({ profile, registrationCode, examDescription, examCode, section }) {
        const fieldEntries = Object.entries(section.fields || {})
            .filter(([, value]) => hasText(value))
            .map(([label, value]) => `<tr><th>${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`)
            .join('');

        const tableBlocks = Array.isArray(section.tables)
            ? section.tables
                .filter((table) => Array.isArray(table.rows) && table.rows.length)
                .map((table) => {
                    const headers = Array.isArray(table.headers) && table.headers.length
                        ? table.headers
                        : Array.from({ length: Math.max(...table.rows.map((row) => row.length), 0) }, (_, index) => `Column ${index + 1}`);

                    return `
                        <section style="margin-top: 24px;">
                            ${table.title ? `<h2>${escapeHtml(table.title)}</h2>` : ''}
                            <table>
                                <thead>
                                    <tr>${headers.map((header) => `<th>${escapeHtml(header)}</th>`).join('')}</tr>
                                </thead>
                                <tbody>
                                    ${table.rows.map((row) => `<tr>${headers.map((_, index) => `<td>${escapeHtml(row[index] || '')}</td>`).join('')}</tr>`).join('')}
                                </tbody>
                            </table>
                        </section>
                    `;
                })
                .join('')
            : '';

        return `
            <!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8">
                <title>Saved SOA Admit Snapshot</title>
                <style>
                    :root { color-scheme: light; }
                    body { font-family: Arial, sans-serif; padding: 24px; color: #111; background: #fff; }
                    table { width: 100%; border-collapse: collapse; margin-top: 16px; }
                    th, td { border: 1px solid #d0d0d0; padding: 10px; vertical-align: top; text-align: left; overflow-wrap: anywhere; }
                    th { background: #f4f4f4; }
                    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-top: 16px; }
                    .card { border: 1px solid #ddd; padding: 12px; border-radius: 8px; }
                    h1, h2 { margin-bottom: 8px; }
                    @media (max-width: 600px) {
                        body { padding: 16px; }
                        .grid { grid-template-columns: 1fr; }
                    }
                    @media print {
                        @page { margin: 14mm; }
                        body { padding: 0; }
                        .card, table { break-inside: avoid; }
                    }
                </style>
            </head>
            <body>
                <h1>Saved SOA Admit Snapshot</h1>
                <p>This file was generated from the latest saved SOA import inside ITERasn hub.</p>

                <div class="grid">
                    <div class="card"><strong>Student</strong><br>${escapeHtml(profile.studentName || '--')}</div>
                    <div class="card"><strong>Registration Number</strong><br>${escapeHtml(profile.registrationNumber || '--')}</div>
                    <div class="card"><strong>Program</strong><br>${escapeHtml(profile.program || '--')}</div>
                    <div class="card"><strong>Branch</strong><br>${escapeHtml(profile.branch || '--')}</div>
                    <div class="card"><strong>Semester</strong><br>${escapeHtml(profile.semester || '--')}</div>
                    <div class="card"><strong>Academic Year</strong><br>${escapeHtml(profile.academicYear || '--')}</div>
                </div>

                <table>
                    <tbody>
                        <tr><th>Registration Code</th><td>${escapeHtml(registrationCode || '--')}</td></tr>
                        <tr><th>Exam Description</th><td>${escapeHtml(examDescription || '--')}</td></tr>
                        <tr><th>Exam Code</th><td>${escapeHtml(examCode || '--')}</td></tr>
                    </tbody>
                </table>

                ${fieldEntries ? `<table><tbody>${fieldEntries}</tbody></table>` : ''}
                ${tableBlocks}
            </body>
            </html>
        `;
    }

    function updateBusyState(isBusy, label) {
        const downloadBtn = document.getElementById('downloadBtn');
        if (!downloadBtn) return;
        downloadBtn.disabled = isBusy || !currentSnapshot?.raw?.sections?.admitCard;
        downloadBtn.textContent = label;
    }

    function normalizeLabel(value) {
        return String(value || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '');
    }

    function hasText(value) {
        return Boolean(String(value || '').trim());
    }

    function isNotFound(error) {
        return Boolean(error && error.status === 404);
    }

    function sanitizeFilePart(value) {
        return String(value || 'snapshot')
            .replace(/[^a-z0-9_-]+/gi, '-')
            .replace(/-+/g, '-')
            .replace(/^-|-$/g, '') || 'snapshot';
    }

    function escapeHtml(value) {
        // Local escaping (never fall back to raw text): every server-supplied
        // name/exam/field value interpolated into the downloaded file goes
        // through here. APP.sanitize does the same, but must not be load-bearing.
        return String(value || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }
})();
