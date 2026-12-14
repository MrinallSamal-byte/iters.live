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

    const user = APP.Storage.get('user') || {};
    let performanceChart = null;
    let gradeChart = null;
    // Last chart inputs, re-rendered on app:themechange so colours baked in
    // at creation (legend/axis text, grade palette) follow the theme.
    let lastPerformanceInput = null;
    let lastGradeSummary = null;
    let lastProjectionTarget = null;
    let projectionDefaulted = false;

    window.addEventListener('app:themechange', () => {
        if (lastPerformanceInput) {
            renderPerformanceChart(lastPerformanceInput.semesterResults, lastPerformanceInput.fallbackSgpa);
        }
        if (lastGradeSummary) {
            renderGradeChart(lastGradeSummary);
        }
    });

    document.addEventListener('DOMContentLoaded', async () => {
        if (typeof NavLoader !== 'undefined') {
            await NavLoader.load('student', 'marks');
        }

        initCgpaPlanner();
        initMarksPlanner();
        await loadMarksData();
    });

    function initCgpaPlanner() {
        const form = document.getElementById('projectionForm');
        const input = document.getElementById('targetCgpaInput');

        if (!form || !input || form.dataset.projectionBound === 'true') return;
        form.dataset.projectionBound = 'true';

        form.addEventListener('submit', (event) => {
            event.preventDefault();
            runCgpaProjection(input.value);
        });
    }

    // "What do I need?" end-sem planner (client/js/marks-planner.js).
    // Live textContent-only updates; nothing is persisted. Inputs stay
    // blank with placeholders: summary rows carry a subject total and
    // internal marks obtained, but no internal-total / end-sem-total
    // split (and there is no row-selection UI), so no truthful value
    // can be prefilled. Hidden-safe: if the util is absent the panel
    // is hidden instead of breaking the page.
    function initMarksPlanner() {
        const panel = document.getElementById('marksPlannerPanel');
        if (!panel) return;

        const planner = typeof window !== 'undefined' ? window.MarksPlanner : null;
        const obtainedEl = document.getElementById('marksPlannerInternalObtained');
        const internalTotalEl = document.getElementById('marksPlannerInternalTotal');
        const endSemTotalEl = document.getElementById('marksPlannerEndSemTotal');
        const targetEl = document.getElementById('marksPlannerTarget');
        const resultEl = document.getElementById('marksPlannerResult');

        if (!planner || typeof planner.neededForGrade !== 'function'
            || !obtainedEl || !internalTotalEl || !endSemTotalEl || !targetEl || !resultEl
            || panel.dataset.marksPlannerBound === 'true') {
            if (!panel.dataset.marksPlannerBound) panel.hidden = true;
            return;
        }
        panel.dataset.marksPlannerBound = 'true';

        function updateMarksPlanner() {
            const obtained = obtainedEl.value;
            const internalTotal = internalTotalEl.value;
            const endSemTotal = endSemTotalEl.value;
            if (String(obtained).trim() === '' || String(internalTotal).trim() === ''
                || String(endSemTotal).trim() === '') {
                resultEl.textContent = 'Enter your internal marks obtained, internal total, and end-sem total to see what you need.';
                return;
            }

            const components = {
                internal: { obtained, total: internalTotal },
                endSem: { total: endSemTotal }
            };
            const result = planner.neededForGrade({ ...components, target: targetEl.value });
            let text = result && typeof result.message === 'string' && result.message
                ? result.message
                : 'Enter your internal marks obtained, internal total, and end-sem total to see what you need.';

            if (typeof planner.bestWorstCase === 'function') {
                const range = planner.bestWorstCase(components);
                if (range) {
                    text += '\nRange: ' + range.worstPercent + '% (' + range.worstGrade
                        + ') if you score 0 in the end sem, up to ' + range.bestPercent
                        + '% (' + range.bestGrade + ') with full marks.';
                }
            }
            resultEl.textContent = text;
        }

        [obtainedEl, internalTotalEl, endSemTotalEl].forEach((el) => {
            el.addEventListener('input', updateMarksPlanner);
        });
        targetEl.addEventListener('change', updateMarksPlanner);
        targetEl.addEventListener('input', updateMarksPlanner);
        updateMarksPlanner();
    }

    function setCgpaPlannerDefault(cgpa) {
        if (projectionDefaulted) return;
        const input = document.getElementById('targetCgpaInput');
        if (!input || !Number.isFinite(cgpa) || cgpa <= 0) return;
        input.value = (Math.ceil(cgpa * 2) / 2).toFixed(1);
        projectionDefaulted = true;
    }

    async function runCgpaProjection(rawValue) {
        const resultEl = document.getElementById('projectionResult');
        const button = document.getElementById('projectButton');
        if (!resultEl || !button) return;

        const target = Number(rawValue);
        // Number('') is 0, so an empty submit must be rejected explicitly
        // instead of silently projecting a 0 target.
        if (rawValue == null || String(rawValue).trim() === '' || !Number.isFinite(target) || target < 0 || target > 10) {
            showProjectionMessage('Enter a target CGPA between 0 and 10.');
            return;
        }

        lastProjectionTarget = target;
        button.disabled = true;
        resultEl.classList.add('is-visible');
        resultEl.innerHTML = '<span class="projection-muted">PROJECTING...</span>';

        try {
            const response = await APP.API.get(`/marks/projection?target=${encodeURIComponent(String(target))}`);
            if (response && response.success) {
                renderCgpaProjection(response);
            } else {
                showProjectionMessage((response && response.message) || 'Credit information unavailable for projection');
            }
        } catch (error) {
            console.error('CGPA projection failed:', error);
            showProjectionError(error && error.message ? error.message : 'Projection could not be loaded.');
        } finally {
            button.disabled = false;
        }
    }

    function renderCgpaProjection(data) {
        const resultEl = document.getElementById('projectionResult');
        if (!resultEl) return;

        const current = formatFixed(data.currentCgpa, 2);
        const target = formatFixed(data.targetCgpa, 1);
        const needed = formatFixed(data.requiredAverageSgpa, 2);
        const feasible = Boolean(data.feasible);

        resultEl.innerHTML = `
            <span class="projection-line">CURRENT ${escapeHtml(current)} / TARGET ${escapeHtml(target)} / NEED AVG SGPA ${escapeHtml(needed)} NEXT SEM</span>
            <span class="${feasible ? 'proj-tag feasible' : 'proj-tag not-feasible'}">${feasible ? 'FEASIBLE' : 'NOT FEASIBLE'}</span>
        `;
    }

    function showProjectionMessage(message) {
        const resultEl = document.getElementById('projectionResult');
        if (!resultEl) return;
        resultEl.classList.add('is-visible');
        resultEl.innerHTML = `<span class="projection-muted">${escapeHtml(message)}</span>`;
    }

    function showProjectionError(message) {
        const resultEl = document.getElementById('projectionResult');
        if (!resultEl) return;
        resultEl.classList.add('is-visible');
        resultEl.innerHTML = `
            <span class="projection-muted">${escapeHtml(message)}</span>
            <button type="button" id="projectionRetry" class="projection-retry">RETRY</button>
        `;

        const retry = document.getElementById('projectionRetry');
        if (retry) {
            retry.addEventListener('click', () => runCgpaProjection(lastProjectionTarget));
        }
    }

    async function loadMarksData() {
        const studentId = user.id || user.registration_number;

        if (!studentId) {
            showEmptyMarks('Student account details are incomplete. Log in again and retry.');
            return;
        }

        try {
            const response = await APP.API.get(`/marks/student/${encodeURIComponent(studentId)}`);
            const summary = Array.isArray(response?.data?.summary) ? response.data.summary : [];
            const semesterResults = Array.isArray(response?.data?.semesterResults) ? response.data.semesterResults : [];

            if (response?.success && (summary.length || semesterResults.length)) {
                displayMarks(response.data);
                return;
            }

            if (response?.success) {
                showEmptyMarks('No imported marks or semester results are saved for this account yet.');
            } else {
                // A success:false body is a load failure, not "no data yet".
                showEmptyMarks((response && response.message) || 'Marks could not be loaded. Reconnect your SOA portal and try again.', true);
            }
        } catch (error) {
            console.error('Failed to load marks:', error);
            showEmptyMarks('Marks could not be loaded. Reconnect your SOA portal and try again.', true);
            if (typeof Toast !== 'undefined') {
                Toast.error(error.message || 'Failed to load marks data', 'Error');
            }
        }
    }

    function reconnectCtaHtml() {
        return '<a class="reconnect-cta" href="/connect-portal.html" style="display:inline-block;margin-top:0.6rem;padding:0.5rem 0.9rem;border:1px solid var(--primary);font-family:\'IBM Plex Mono\',monospace;font-size:0.68rem;letter-spacing:0.12em;color:var(--color-accent-text);text-decoration:none;background:transparent;">CONNECT SOA PORTAL</a>';
    }

    function showEmptyMarks(message, isLoadError = false) {
        setText('currentCGPA', '--');
        setText('currentSGPA', '--');
        setText('totalSubjects', '--');
        setText('classRank', '--');
        setText('topSubject', 'No marks snapshot');
        setText('averageScore', message);
        setText('weakSubject', 'Reconnect SOA to import marks again.');

        const tbody = document.getElementById('marksTableBody');
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;">${escapeHtml(message)}<div>${reconnectCtaHtml()}</div></td></tr>`;
        }

        const historyEl = document.getElementById('semesterHistory');
        if (historyEl) {
            historyEl.innerHTML = `<div class="semester-card"><p style="margin:0;">${escapeHtml(message)}</p></div>`;
        }

        destroyCharts();
        markChartEmpty('performanceChart', isLoadError);
        markChartEmpty('gradeDistChart', isLoadError);
    }

    function displayMarks(data) {
        const summary = Array.isArray(data?.summary) ? data.summary : [];
        const semesterResults = Array.isArray(data?.semesterResults) ? data.semesterResults : [];
        const cgpa = finiteNumberOrNull(data?.cgpa);

        if (!summary.length && !semesterResults.length) {
            showEmptyMarks('No imported marks or semester results are saved for this account yet.');
            return;
        }

        const subjectStats = buildSubjectStats(summary);
        // Fall back to the derived average only when it comes from at least
        // one row with a usable total; otherwise stay null ('--') instead of
        // showing a fake 0.00 CGPA/SGPA. A genuine 0 is finite and is kept.
        const derivedGpa = subjectStats.averagePercentage != null ? subjectStats.averagePercentage / 10 : null;
        const resolvedCgpa = cgpa != null ? cgpa : derivedGpa;
        const latestSemester = semesterResults.length ? semesterResults[semesterResults.length - 1] : null;
        const latestSgpa = finiteNumberOrNull(latestSemester?.sgpa);
        const resolvedSgpa = latestSgpa != null ? latestSgpa : derivedGpa;

        setText('currentCGPA', resolvedCgpa != null ? resolvedCgpa.toFixed(2) : '--');
        setText('currentSGPA', resolvedSgpa != null ? resolvedSgpa.toFixed(2) : '--');
        setText('totalSubjects', String(countDistinctSubjects(summary) ?? '--'));
        setText('classRank', '--');
        setText(
            'topSubject',
            subjectStats.topSubject && subjectStats.topPercentage != null
                ? `${subjectStats.topSubject} with ${subjectStats.topPercentage.toFixed(1)}%`
                : 'No subject summary available'
        );
        setText(
            'averageScore',
            subjectStats.averagePercentage != null
                ? `${subjectStats.averagePercentage.toFixed(1)}% across imported subject summaries`
                : (summary.length
                    ? 'Subject summaries were imported without usable marks totals.'
                    : 'Semester result rows were imported without subject-level marks.')
        );
        setText(
            'weakSubject',
            subjectStats.weakSubject
                ? `${subjectStats.weakSubject} needs the most attention`
                : 'No weak subject could be derived from the imported data.'
        );

        renderMarksTable(summary);
        renderSemesterHistory(semesterResults, resolvedCgpa, resolvedSgpa);
        renderPerformanceChart(semesterResults, resolvedSgpa);
        renderGradeChart(summary);
        setCgpaPlannerDefault(resolvedCgpa);
        loadSubjectComparison();
    }

    async function loadSubjectComparison() {
        try {
            const response = await APP.API.get('/analytics/subject-comparison?studentId=me');
            const data = response?.data;
            if (!response?.success || !Array.isArray(data?.subjects) || !data.subjects.length) return;
            const wrap = document.querySelector('#marksTableBody')?.closest('.table-responsive');
            if (!wrap || document.getElementById('subjectComparisonLine')) return;
            const line = document.createElement('p');
            line.id = 'subjectComparisonLine';
            line.style.cssText = 'margin:0.6rem 0 0;font-family:\'IBM Plex Mono\',monospace;font-size:0.72rem;letter-spacing:0.06em;color:var(--text-secondary);';
            line.textContent = 'CLASS AVERAGE \u00b7 ' + data.subjects
                .map((subject, i) => {
                    const classAverage = finiteNumberOrNull(data.classAverage?.[i]);
                    return `${subject}: ${classAverage != null ? `${classAverage.toFixed(1)}%` : '--'}`;
                })
                .join(' \u00b7 ');
            wrap.insertAdjacentElement('afterend', line);
        } catch (_) { }
    }

    // Finite number or null. Empty strings and null count as "no value"
    // (Number('') would otherwise become a fake 0), while a real 0 is kept.
    function finiteNumberOrNull(value) {
        if (value == null || (typeof value === 'string' && value.trim() === '')) return null;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }

    function formatFixed(value, digits) {
        const parsed = finiteNumberOrNull(value);
        return parsed != null ? parsed.toFixed(digits) : '--';
    }

    // Summary rows use avg_marks/avg_total in both server dialects
    // (teacher/firebase buildMarksSummary and portal buildMarksRouteData);
    // raw marks records use marks_obtained/total_marks. Accept either, but
    // a null or non-positive total means the percentage is unknown (null),
    // never a fake 0% that drags averages and earns a 'C' grade.
    function subjectMarksTotals(subject) {
        return {
            marks: finiteNumberOrNull(subject?.avg_marks) ?? finiteNumberOrNull(subject?.marks_obtained),
            total: finiteNumberOrNull(subject?.avg_total) ?? finiteNumberOrNull(subject?.total_marks)
        };
    }

    function subjectPercentage(subject) {
        const { marks, total } = subjectMarksTotals(subject);
        return marks != null && total != null && total > 0 ? (marks / total) * 100 : null;
    }

    function isSyntheticSemesterRow(subject) {
        // Portal fallback synthesises one summary row per semester
        // (subject "Semester N", exam_type "Semester Result") when no
        // subject records exist; those rows are not subjects.
        return subject?.exam_type === 'Semester Result' && /^Semester\s/.test(String(subject?.subject || ''));
    }

    function countDistinctSubjects(summary) {
        const keys = new Set();
        (summary || []).forEach((subject) => {
            if (!subject || isSyntheticSemesterRow(subject)) return;
            const key = String(subject.subject_code || subject.subject || '').trim();
            if (key) keys.add(key);
        });
        return keys.size ? keys.size : null;
    }

    function buildSubjectStats(summary) {
        let totalPercentage = 0;
        let validCount = 0;
        let topSubject = null;
        let topPercentage = null;
        let weakSubject = null;
        let weakPercentage = null;

        (summary || []).forEach((subject) => {
            const percentage = subjectPercentage(subject);
            if (percentage == null) return;
            totalPercentage += percentage;
            validCount += 1;

            if (topPercentage == null || percentage > topPercentage) {
                topPercentage = percentage;
                topSubject = subject.subject || subject.subject_code || 'Unknown';
            }

            if (weakPercentage == null || percentage < weakPercentage) {
                weakPercentage = percentage;
                weakSubject = subject.subject || subject.subject_code || 'Unknown';
            }
        });

        return {
            averagePercentage: validCount ? totalPercentage / validCount : null,
            topSubject,
            topPercentage,
            weakSubject
        };
    }

    function renderMarksTable(summary) {
        const tbody = document.getElementById('marksTableBody');
        if (!tbody) return;

        if (!summary.length) {
            tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;">No imported subject summary is available.</td></tr>';
            return;
        }

        tbody.innerHTML = summary.map((subject) => {
            const { marks, total } = subjectMarksTotals(subject);
            const percentage = subjectPercentage(subject);
            const grade = percentage == null ? null
                : percentage >= 90 ? 'A+' : percentage >= 80 ? 'A' : percentage >= 70 ? 'B+' : percentage >= 60 ? 'B' : 'C';
            // The portal summary has one average mark per subject. The Internal / External
            // columns used to be made up as a 30% / 70% split of it, which looks like
            // real data. Show only what the source actually provides.
            const internal = subject.internal_marks ?? subject.internalMarks;
            const external = subject.external_marks ?? subject.externalMarks;
            const credits = subject.credits;
            const totalLabel = marks != null && total != null && total > 0
                ? `${marks.toFixed(1)} / ${Number(total.toFixed(2))}`
                : '--';

            return `
                <tr>
                    <td><strong>${escapeHtml(subject.subject_code || 'N/A')}</strong></td>
                    <td>${escapeHtml(subject.subject || 'Unknown')}</td>
                    <td>${escapeHtml(internal != null && internal !== '' ? String(internal) : '--')}</td>
                    <td>${escapeHtml(external != null && external !== '' ? String(external) : '--')}</td>
                    <td><strong>${escapeHtml(totalLabel)}</strong></td>
                    <td>${grade ? `<span class="badge badge-${grade.replace('+', '')}">${grade}</span>` : '--'}</td>
                    <td>${escapeHtml(credits != null && credits !== '' ? String(credits) : '--')}</td>
                </tr>
            `;
        }).join('');
    }

    function renderSemesterHistory(semesterResults, fallbackCgpa, fallbackSgpa) {
        const historyEl = document.getElementById('semesterHistory');
        if (!historyEl) return;

        const rows = semesterResults.length
            ? semesterResults
            : [{
                semester: 'Latest',
                sgpa: fallbackSgpa,
                cgpa: fallbackCgpa,
                courseCredits: null
            }];

        // Only courseCredits is shown as credits: the firebase dialect's
        // semester `credits` field is a subject count (buildSemesterData),
        // not credit hours, so it must not be relabelled here.
        historyEl.innerHTML = rows.map((item) => `
            <div class="semester-card">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:1rem;">
                    <h4 style="margin:0; color:var(--color-accent-text);">Semester ${escapeHtml(item.semester || 'Latest')}</h4>
                    <span style="color: var(--text-secondary); font-size:0.85rem;">
                        ${finiteNumberOrNull(item.courseCredits) != null ? `${escapeHtml(String(finiteNumberOrNull(item.courseCredits)))} credits` : 'Imported snapshot'}
                    </span>
                </div>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:1rem;">
                    <div>
                        <p style="margin:0; color: var(--text-secondary); font-size:0.85rem;">SGPA</p>
                        <p style="margin:0.25rem 0 0 0; font-size:1.5rem; font-weight:700; color: var(--text-primary);">
                            ${escapeHtml(formatFixed(item.sgpa, 2))}
                        </p>
                    </div>
                    <div>
                        <p style="margin:0; color: var(--text-secondary); font-size:0.85rem;">CGPA</p>
                        <p style="margin:0.25rem 0 0 0; font-size:1.5rem; font-weight:700; color: var(--text-primary);">
                            ${escapeHtml(formatFixed(item.cgpa, 2))}
                        </p>
                    </div>
                </div>
            </div>
        `).join('');
    }

    function renderPerformanceChart(semesterResults, fallbackSgpa) {
        const canvas = document.getElementById('performanceChart');
        if (!canvas || typeof Chart === 'undefined') return;
        lastPerformanceInput = { semesterResults, fallbackSgpa };

        // Unknown SGPA stays null (a gap), never a plotted fake 0.
        const points = semesterResults.length
            ? semesterResults.map((item) => ({
                label: `Sem ${item.semester || '?'}`,
                value: finiteNumberOrNull(item.sgpa)
            }))
            : [{
                label: 'Latest',
                value: finiteNumberOrNull(fallbackSgpa)
            }];

        performanceChart = destroyChart(performanceChart, canvas);

        const finiteValues = points.map((item) => item.value).filter((value) => value != null);
        canvas.setAttribute('aria-label', finiteValues.length
            ? `Performance trend chart. ${points.map((item) => `${item.label}: ${item.value != null ? item.value.toFixed(2) : 'no data'}`).join(', ')}`
            : 'Performance trend chart. No SGPA data yet.');
        if (!finiteValues.length) {
            markChartEmpty('performanceChart', false);
            return;
        }
        clearChartEmpty('performanceChart');

        performanceChart = new Chart(canvas, {
            type: 'line',
            data: {
                labels: points.map((item) => item.label),
                datasets: [{
                    label: 'SGPA',
                    data: points.map((item) => item.value),
                    borderColor: '#d71921',
                    backgroundColor: 'rgba(215, 25, 33, 0.16)',
                    tension: 0.35,
                    fill: true,
                    borderWidth: 3,
                    pointRadius: 4
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { display: false }
                },
                scales: {
                    x: {
                        ticks: { color: chartTextColor() },
                        grid: { display: false }
                    },
                    y: {
                        beginAtZero: false,
                        min: Math.max(Math.min(...finiteValues, 7) - 1, 0),
                        max: 10,
                        ticks: { color: chartTextColor() },
                        grid: { color: chartGridColor() }
                    }
                }
            }
        });
    }

    function renderGradeChart(summary) {
        const canvas = document.getElementById('gradeDistChart');
        if (!canvas || typeof Chart === 'undefined') return;
        lastGradeSummary = summary;

        gradeChart = destroyChart(gradeChart, canvas);

        const grades = { 'A+': 0, 'A': 0, 'B+': 0, 'B': 0, 'C': 0 };
        (summary || []).forEach((subject) => {
            const percentage = subjectPercentage(subject);
            if (percentage == null) return;
            if (percentage >= 90) grades['A+'] += 1;
            else if (percentage >= 80) grades['A'] += 1;
            else if (percentage >= 70) grades['B+'] += 1;
            else if (percentage >= 60) grades['B'] += 1;
            else grades['C'] += 1;
        });

        const validCount = Object.values(grades).reduce((sum, count) => sum + count, 0);
        canvas.setAttribute('aria-label', validCount
            ? `Grade distribution chart. ${Object.entries(grades).map(([grade, count]) => `${grade}: ${count}`).join(', ')}`
            : 'Grade distribution chart. No grade data yet.');
        if (!validCount) {
            markChartEmpty('gradeDistChart', false);
            return;
        }
        clearChartEmpty('gradeDistChart');

        gradeChart = new Chart(canvas, {
            type: 'doughnut',
            data: {
                labels: Object.keys(grades),
                datasets: [{
                    data: Object.values(grades),
                    // The 'A' slice was white, invisible on the light theme.
                    backgroundColor: isLightTheme()
                        ? ['#d71921', '#1d1d20', '#8a8a8a', '#bdbdbd', '#5a5a5a']
                        : ['#d71921', '#ffffff', '#8a8a8a', '#4a4a4a', '#7b7b7b'],
                    borderWidth: 0
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: true,
                plugins: {
                    legend: {
                        position: 'bottom',
                        labels: {
                            color: chartTextColor(),
                            font: { size: 12 }
                        }
                    }
                }
            }
        });
    }

    function isLightTheme() {
        return document.body.classList.contains('light-theme');
    }

    function chartTextColor() {
        return isLightTheme() ? '#1d1d20' : '#f6f3ee';
    }

    function chartGridColor() {
        return isLightTheme() ? 'rgba(29, 29, 32, 0.1)' : 'rgba(255,255,255,0.1)';
    }

    // Destroy the tracked instance and any Chart.js instance still bound to
    // the canvas, then forget both so a re-render cannot leak/double-destroy.
    function destroyChart(chart, canvas) {
        try { if (chart) chart.destroy(); } catch (_) { /* already destroyed */ }
        try {
            const existing = canvas && typeof Chart !== 'undefined' && typeof Chart.getChart === 'function'
                ? Chart.getChart(canvas) : null;
            if (existing && existing !== chart) existing.destroy();
        } catch (_) { /* no live instance */ }
        return null;
    }

    function markChartEmpty(canvasId, loadFailed) {
        const canvas = document.getElementById(canvasId);
        if (!canvas || !canvas.parentElement) return;
        const wrapper = canvas.parentElement;
        canvas.style.display = 'none';
        if (wrapper.querySelector('.chart-empty')) return;
        const empty = document.createElement('div');
        empty.className = 'chart-empty';
        empty.innerHTML = loadFailed
            ? '<div class="chart-empty-label">DATA COULD NOT BE LOADED</div>'
            : '<div class="chart-empty-label">NO DATA YET</div>';
        wrapper.appendChild(empty);
    }

    function clearChartEmpty(canvasId) {
        const canvas = document.getElementById(canvasId);
        if (!canvas || !canvas.parentElement) return;
        const empty = canvas.parentElement.querySelector('.chart-empty');
        if (empty) empty.remove();
        canvas.style.display = '';
    }

    function destroyCharts() {
        performanceChart = destroyChart(performanceChart, document.getElementById('performanceChart'));
        gradeChart = destroyChart(gradeChart, document.getElementById('gradeDistChart'));
        lastPerformanceInput = null;
        lastGradeSummary = null;
    }

    function setText(id, value) {
        const element = document.getElementById(id);
        if (element) {
            element.textContent = value;
        }
    }

    function escapeHtml(value) {
        const text = value == null ? '' : String(value);
        if (APP.sanitize) return APP.sanitize(text);
        return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
})();
