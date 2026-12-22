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
    let attendanceChart = null;
    let lastChartData = null;
    let lastBunkSummary = null;
    let bunkRequestSeq = 0;

    // main.js dispatches this after toggling body.light-theme; the chart
    // legend colour is baked at creation, so re-render from the last data.
    window.addEventListener('app:themechange', () => {
        if (lastChartData) renderAttendanceChart(lastChartData.present, lastChartData.absent);
    });

    document.addEventListener('DOMContentLoaded', async () => {
        if (typeof NavLoader !== 'undefined') {
            await NavLoader.load('student', 'attendance');
        }

        const breakdownToggle = document.getElementById('bunkBreakdownToggle');
        const breakdownWrap = document.getElementById('bunkBreakdownWrap');
        if (breakdownToggle && breakdownWrap) {
            breakdownToggle.addEventListener('click', () => {
                const expanded = breakdownToggle.getAttribute('aria-expanded') === 'true';
                breakdownToggle.setAttribute('aria-expanded', String(!expanded));
                breakdownWrap.hidden = expanded;
                breakdownToggle.textContent = expanded ? 'Show per-subject breakdown' : 'Hide per-subject breakdown';
            });
        }

        const thresholdSelect = document.getElementById('bunkThreshold');
        if (thresholdSelect) {
            thresholdSelect.addEventListener('change', () => {
                renderBunkBudget(lastBunkSummary, Number(thresholdSelect.value) || 75);
            });
        }

        await loadAttendanceData();
    });

    function offlineCacheReady() {
        try {
            return Boolean(window.APP && window.APP.OfflineCache && window.APP.OfflineCache.available && window.APP.OfflineCache.available());
        } catch (_) {
            return false;
        }
    }

    async function offlineCachePut(key, value) {
        if (!offlineCacheReady()) return;
        try {
            await window.APP.OfflineCache.put(key, value);
            await window.APP.OfflineCache.setStamp(key, new Date().toISOString());
        } catch (_) { }
    }

    async function offlineCacheGet(key) {
        if (!offlineCacheReady()) return null;
        try {
            return await window.APP.OfflineCache.get(key);
        } catch (_) {
            return null;
        }
    }

    async function offlineCacheStamp(key) {
        if (!offlineCacheReady()) return null;
        try {
            return await window.APP.OfflineCache.getStamp(key);
        } catch (_) {
            return null;
        }
    }

    async function showCachedBadge() {
        const hero = document.querySelector('.page-hero .hero-content-inline > div');
        if (!hero || document.getElementById('attendanceCacheBadge')) return;
        const stamp = await offlineCacheStamp('attendance');
        const badge = document.createElement('div');
        badge.id = 'attendanceCacheBadge';
        badge.className = 'cache-badge';
        badge.textContent = formatStampLabel(stamp);
        hero.appendChild(badge);
    }

    function formatStampLabel(stamp) {
        const date = typeof stamp === 'string' && stamp ? new Date(stamp) : null;
        if (!date || Number.isNaN(date.getTime())) return 'CACHED';
        const pad = (value) => String(value).padStart(2, '0');
        return `CACHED \u00b7 SYNCED ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    function reconnectCtaHtml() {
        return '<a class="reconnect-cta" href="/connect-portal.html">Reconnect SOA portal</a>';
    }

    function isLightTheme() {
        return document.body.classList.contains('light-theme');
    }

    function chartTextColor() {
        return isLightTheme() ? '#1d1d20' : '#f6f3ee';
    }

    async function loadAttendanceData() {
        const studentId = user.id || user.registration_number;

        if (!studentId) {
            showEmptyAttendance('Student account details are incomplete. Log in again and retry.');
            return;
        }

        try {
            const response = await APP.API.get(`/attendance/student/${encodeURIComponent(studentId)}`);
            if (response?.success && Array.isArray(response.data?.summary) && response.data.summary.length) {
                await offlineCachePut('attendance', response.data);
                displayAttendance(response.data);
                return;
            }

            showEmptyAttendance('No imported attendance is saved for this account yet.');
        } catch (error) {
            console.error('Failed to load attendance:', error);
            const cachedSnapshot = await offlineCacheGet('attendance');
            if (cachedSnapshot && Array.isArray(cachedSnapshot.summary) && cachedSnapshot.summary.length) {
                await showCachedBadge();
                displayAttendance(cachedSnapshot);
                return;
            }
            showEmptyAttendance('Attendance could not be loaded. Reconnect your SOA portal and try again.');
            if (typeof Toast !== 'undefined') {
                Toast.error(error.message || 'Failed to load attendance data', 'Error');
            }
        }
    }

    function showEmptyAttendance(message) {
        setText('overallAttendance', '--');
        setText('totalClasses', '--');
        setText('presentClasses', '--');
        setText('absentClasses', '--');

        const warningEl = document.getElementById('lowAttendanceWarning');
        if (warningEl) {
            warningEl.innerHTML = `${escapeHtml(message)}<br>${reconnectCtaHtml()}`;
        }
        setText('weeklyAttendance', 'No saved attendance snapshot is available.');

        const tbody = document.getElementById('attendanceTableBody');
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;">${escapeHtml(message)}<div class="reconnect-cta-wrap">${reconnectCtaHtml()}</div></td></tr>`;
        }

        setBunkBudgetLine(null);
        lastBunkSummary = null;
        bunkRequestSeq += 1;
        lastChartData = null;
        const chartCanvas = document.getElementById('attendanceChart');
        if (chartCanvas) {
            chartCanvas.setAttribute('aria-label', 'Attendance distribution: no data available');
            showChartEmpty(chartCanvas, true);
        }

        const bunkBody = document.getElementById('bunkTableBody');
        if (bunkBody) {
            bunkBody.innerHTML = '';
        }

        if (attendanceChart) {
            attendanceChart.destroy();
            attendanceChart = null;
        }
    }

    function displayAttendance(data) {
        const summary = Array.isArray(data?.summary) ? data.summary : [];
        if (!summary.length) {
            showEmptyAttendance('No imported attendance is saved for this account yet.');
            return;
        }

        let totalPresent = 0;
        let totalClasses = 0;
        summary.forEach((subject) => {
            totalPresent += Number(subject.present_count || 0);
            totalClasses += Number(subject.total_classes || 0);
        });

        const overallPercentage = totalClasses > 0 ? Math.round((totalPresent / totalClasses) * 100) : 0;
        const absentClasses = Math.max(totalClasses - totalPresent, 0);
        const hasClasses = totalClasses > 0;

        setText('overallAttendance', hasClasses ? `${overallPercentage}%` : '--');
        setText('totalClasses', String(totalClasses));
        setText('presentClasses', String(totalPresent));
        setText('absentClasses', String(absentClasses));

        renderAttendanceChart(totalPresent, absentClasses);
        renderAttendanceTable(summary);
        renderBunkBudget(summary);

        const lowAttendance = summary.filter((subject) => {
            const total = Number(subject.total_classes || 0);
            const present = Number(subject.present_count || 0);
            return total > 0 && ((present / total) * 100) < 75;
        });

        setText(
            'lowAttendanceWarning',
            !hasClasses
                ? 'No classes have been held yet, so there is no attendance to assess.'
                : lowAttendance.length
                    ? `${lowAttendance.length} subject(s) are below 75% attendance.`
                    : 'All imported subjects currently meet the 75% attendance target.'
        );
        setText('weeklyAttendance', hasClasses ? `Latest imported overall attendance: ${overallPercentage}%` : 'No classes have been held yet.');
    }

    // A canvas with nothing to draw is just a blank box: say so instead.
    function showChartEmpty(canvas, isEmpty) {
        const holder = canvas.parentElement;
        if (!holder) return;
        let empty = holder.querySelector('.chart-empty');
        if (isEmpty && !empty) {
            empty = document.createElement('div');
            empty.className = 'chart-empty';
            empty.innerHTML = '<div class="chart-empty-label">No classes recorded yet</div><a class="stat-connect-link" href="/connect-portal.html">Connect SOA portal \u2192</a>';
            holder.appendChild(empty);
        }
        if (empty) empty.hidden = !isEmpty;
        canvas.hidden = isEmpty;
    }

    function renderAttendanceChart(totalPresent, absentClasses) {
        const canvas = document.getElementById('attendanceChart');
        if (!canvas) return;

        // Text alternative for the canvas, updated with the data so screen
        // readers (and no-Chart.js fallbacks) still convey present/absent.
        canvas.setAttribute('aria-label', (totalPresent + absentClasses) > 0
            ? `Attendance distribution: ${totalPresent} classes present, ${absentClasses} classes absent`
            : 'Attendance distribution: no classes held yet');

        showChartEmpty(canvas, (totalPresent + absentClasses) === 0);

        if ((totalPresent + absentClasses) === 0) {
            lastChartData = null;
            if (attendanceChart) {
                attendanceChart.destroy();
                attendanceChart = null;
            }
            return;
        }
        lastChartData = { present: totalPresent, absent: absentClasses };
        if (typeof Chart === 'undefined') return;

        if (attendanceChart) {
            attendanceChart.destroy();
        }

        attendanceChart = new Chart(canvas, {
            type: 'doughnut',
            data: {
                labels: ['Present', 'Absent'],
                datasets: [{
                    data: [totalPresent, absentClasses],
                    backgroundColor: ['#22c55e', '#ef4444'],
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
                            font: { size: 14 }
                        }
                    }
                }
            }
        });
    }

    async function renderBunkBudget(summary, threshold = 75) {
        lastBunkSummary = Array.isArray(summary) ? summary : null;
        const requestSeq = ++bunkRequestSeq;
        let rows = null;

        try {
            const response = await APP.API.get(`/attendance/bunk-plan?threshold=${encodeURIComponent(threshold)}`);
            if (response?.success && Array.isArray(response.subjects) && response.subjects.length) {
                rows = response.subjects.map((subject) => normalizeBunkRow(subject, Number(response.threshold) || threshold));
            }
        } catch (_) { }

        // A slower earlier request must not overwrite a newer threshold.
        if (requestSeq !== bunkRequestSeq) return;

        if (!rows || !rows.length) {
            rows = computeBunkRowsFromSummary(summary, threshold);
        }

        setBunkBudgetLine(bunkOverallLine(rows, threshold));
        renderBunkTable(rows);
    }

    // Exact bunk math mirroring server/services/attendance-planner.service.js:
    // the target percent is read as the decimal its shortest round-trip
    // string names (99.9 means exactly 99.9%) and converted to a reduced
    // BigInt ratio, so a float quotient cannot inflate recovery by one at
    // exact boundaries (e.g. 0/10 at 99.9% needs 9990, not 9991). The
    // server's 1e-9-class tolerance on the deficit is retained.
    const BUNK_EPSILON_SCALE = 1000000000n;
    const BUNK_MAX_NUMBER_BIGINT = BigInt(Number.MAX_VALUE);

    // Mirror the server planner: derived counts must never become Infinity
    // (reachable only at subnormal targets, but the clamp costs nothing).
    function bunkBigIntToFiniteNumber(value) {
        if (value > BUNK_MAX_NUMBER_BIGINT) return Number.MAX_VALUE;
        if (value < -BUNK_MAX_NUMBER_BIGINT) return -Number.MAX_VALUE;
        return Number(value);
    }

    function bunkGcd(a, b) {
        let x = a < 0n ? -a : a;
        let y = b < 0n ? -b : b;
        while (y !== 0n) {
            const remainder = x % y;
            x = y;
            y = remainder;
        }
        return x;
    }

    function bunkTargetToRatio(threshold) {
        // Planner default: an omitted target means 75%.
        const target = threshold === undefined ? 75
            : (typeof threshold === 'number' ? threshold : Number(threshold));
        if (!Number.isFinite(target) || target <= 0 || target > 100) return null;
        const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(target));
        if (!match) return null;
        const intPart = match[1];
        const fracPart = match[2] || '';
        const exponent = match[3] ? Number(match[3]) : 0;
        const digits = (intPart + fracPart).replace(/^0+/, '') || '0';
        const scale = exponent - fracPart.length;
        let ratioNum;
        let ratioDen;
        if (scale >= 0) {
            ratioNum = BigInt(digits) * (10n ** BigInt(scale));
            ratioDen = 100n;
        } else {
            ratioNum = BigInt(digits);
            ratioDen = (10n ** BigInt(-scale)) * 100n;
        }
        const divisor = bunkGcd(ratioNum, ratioDen);
        return { ratioNum: ratioNum / divisor, ratioDen: ratioDen / divisor };
    }

    function bunkMeetsTargetExact(attended, total, threshold) {
        if (!(total > 0)) return false;
        if (Number.isInteger(attended) && Number.isInteger(total) && attended >= 0) {
            const ratio = bunkTargetToRatio(threshold);
            if (ratio) {
                const deficitNum = (ratio.ratioNum * BigInt(total)) - (BigInt(attended) * ratio.ratioDen);
                return (deficitNum * BUNK_EPSILON_SCALE) <= ratio.ratioDen;
            }
        }
        const fraction = Number(threshold) / 100;
        if (!Number.isFinite(fraction)) return false;
        // Same tolerance units as the planner: deficit in classes.
        return ((fraction * total) - attended) <= 1e-9;
    }

    function bunkPlanFromCounts(attended, total, threshold) {
        if (total === 0) {
            // Planner semantics: attending the next class gives 100%.
            return { below: false, canMiss: 0, recoverNeeded: 1 };
        }
        if (!Number.isFinite(attended) || !Number.isFinite(total) || !(total > 0)) {
            return { below: false, canMiss: null, recoverNeeded: 0 };
        }
        if (Number.isInteger(attended) && Number.isInteger(total) && attended >= 0 && attended <= total) {
            const ratio = bunkTargetToRatio(threshold);
            if (ratio) {
                const deficitNum = (ratio.ratioNum * BigInt(total)) - (BigInt(attended) * ratio.ratioDen);
                const meetsTarget = (deficitNum * BUNK_EPSILON_SCALE) <= ratio.ratioDen;
                if (meetsTarget) {
                    const numerator = ratio.ratioDen - (deficitNum * BUNK_EPSILON_SCALE);
                    return {
                        below: false,
                        canMiss: bunkBigIntToFiniteNumber(numerator / (ratio.ratioNum * BUNK_EPSILON_SCALE)),
                        recoverNeeded: 0
                    };
                }
                if (ratio.ratioNum >= ratio.ratioDen) {
                    // A missed class can never be recovered at 100%.
                    return { below: true, canMiss: 0, recoverNeeded: null };
                }
                const numerator = (deficitNum * BUNK_EPSILON_SCALE) - ratio.ratioDen;
                const denominator = (ratio.ratioDen - ratio.ratioNum) * BUNK_EPSILON_SCALE;
                const needed = (numerator + denominator - 1n) / denominator;
                return { below: true, canMiss: 0, recoverNeeded: bunkBigIntToFiniteNumber(needed < 1n ? 1n : needed) };
            }
        }
        // Best-effort path for inputs the planner rejects (fractional
        // counts, threshold outside (0, 100]): render a row instead of
        // throwing, but never divide by (1 - fraction) at >= 100%.
        const fraction = Number(threshold) / 100;
        if (!Number.isFinite(fraction) || fraction <= 0) {
            return { below: false, canMiss: null, recoverNeeded: 0 };
        }
        const meetsAfter = (n) => ((fraction * (total + n)) - (attended + n)) <= 1e-9;
        if (meetsAfter(0)) {
            if (fraction >= 1) return { below: false, canMiss: 0, recoverNeeded: 0 };
            const canMiss = Math.max(0, Math.floor(attended / fraction - total + 1e-9));
            return { below: false, canMiss: Number.isFinite(canMiss) ? canMiss : null, recoverNeeded: 0 };
        }
        if (fraction >= 1) {
            return { below: true, canMiss: 0, recoverNeeded: null };
        }
        let needed = Math.max(1, Math.ceil(((fraction * total) - attended) / (1 - fraction) - 1e-9));
        // Boundary correction: the float quotient may land a class either
        // side of the exact boundary, so re-check against the condition.
        let guard = 0;
        while (needed > 1 && meetsAfter(needed - 1) && guard < 10) { needed -= 1; guard += 1; }
        guard = 0;
        while (!meetsAfter(needed) && guard < 10) { needed += 1; guard += 1; }
        return { below: true, canMiss: 0, recoverNeeded: needed };
    }

    function normalizeBunkRow(subject, threshold) {
        const attended = Number(subject.attended != null ? subject.attended : subject.present_count) || 0;
        const total = Number(subject.total != null ? subject.total : subject.total_classes) || 0;
        const percentage = subject.percentage != null
            ? Number(subject.percentage)
            : (total > 0 ? (attended / total) * 100 : 0);
        const canMissRaw = subject.canMiss == null ? NaN : Number(subject.canMiss);
        return {
            subject: subject.subject || subject.subject_code || 'Unknown',
            attended,
            total,
            percentage,
            canMiss: Number.isNaN(canMissRaw) ? null : canMissRaw,
            // null (unrecoverable at a 100% target) stays null; it must
            // not be coerced to 0, which rendered as "NEEDS 1".
            recoverNeeded: subject.recoverNeeded == null ? null
                : Math.max(0, Math.ceil(Number(subject.recoverNeeded) || 0)),
            // Boundary from the exact counts, never the rounded stored
            // percentage (66.67 for 2/3 is displayed, not met, at 66.67%).
            below: total > 0 && !bunkMeetsTargetExact(attended, total, threshold)
        };
    }

    function computeBunkRowsFromSummary(summary, threshold) {
        return (Array.isArray(summary) ? summary : []).map((subject) => {
            const attended = Number(subject.present_count || 0);
            const total = Number(subject.total_classes || 0);
            const percentage = total > 0 ? (attended / total) * 100 : 0;
            // Exact planner mirror (see bunkPlanFromCounts): held = 0 gives
            // canMiss 0 / recoverNeeded 1 with below false, and a missed
            // class at a 100% target gives recoverNeeded null, not Infinity.
            const plan = bunkPlanFromCounts(attended, total, threshold);

            return {
                subject: subject.subject || subject.subject_code || 'Unknown',
                attended,
                total,
                percentage,
                canMiss: plan.canMiss,
                recoverNeeded: plan.recoverNeeded,
                below: plan.below
            };
        });
    }

    function bunkOverallLine(rows, threshold) {
        const list = Array.isArray(rows) ? rows : [];
        // No classes held anywhere: there is no bunk budget to report.
        // (Held=0 rows carry recoverNeeded 1 in planner semantics; letting
        // that drive the overall line falsely reported "below target".)
        if (list.length && list.every((row) => !(row.total > 0))) {
            return { threshold, below: false, unrecoverable: false, canMiss: null, recover: 0 };
        }
        let minCanMiss = Infinity;
        let maxRecover = 0;
        let unrecoverable = false;
        list.forEach((row) => {
            if (row.canMiss != null && row.total > 0) minCanMiss = Math.min(minCanMiss, row.canMiss);
            if (row.recoverNeeded == null) {
                // Unrecoverable (100% miss): flag it, never coerce null
                // to "attend 1 more".
                if (row.below) unrecoverable = true;
            } else if (row.below) {
                maxRecover = Math.max(maxRecover, row.recoverNeeded, 1);
            }
        });
        return {
            threshold,
            below: unrecoverable || maxRecover > 0,
            unrecoverable,
            canMiss: Number.isFinite(minCanMiss) ? minCanMiss : null,
            recover: maxRecover
        };
    }

    function setBunkBudgetLine(plan) {
        const el = document.getElementById('bunkBudgetLine');
        if (!el) return;

        if (!plan) {
            el.textContent = '';
            el.classList.remove('below');
            return;
        }

        el.classList.toggle('below', plan.below);
        if (plan.unrecoverable) {
            el.textContent = `CANNOT RECOVER TO ${plan.threshold}%`;
        } else if (plan.below && plan.recover > 0) {
            el.textContent = `ATTEND ${plan.recover} MORE CLASSES TO RECOVER TO ${plan.threshold}%`;
        } else if (!plan.below && plan.canMiss != null) {
            el.textContent = `YOU CAN MISS ${plan.canMiss} MORE CLASSES AND STAY ABOVE ${plan.threshold}%`;
        } else {
            el.textContent = '';
        }
    }

    function renderBunkTable(rows) {
        const tbody = document.getElementById('bunkTableBody');
        if (!tbody) return;

        tbody.innerHTML = rows.map((row) => `
            <tr>
                <td>${escapeHtml(row.subject)}</td>
                <td>${row.attended}</td>
                <td><strong>${row.total > 0 ? row.percentage.toFixed(2) : '0.00'}%</strong></td>
                <td${row.below ? ' class="bunk-needs"' : ''}>${row.below ? (row.recoverNeeded == null ? 'Cannot recover' : `NEEDS ${row.recoverNeeded || 1}`) : (row.canMiss != null ? row.canMiss : '-')}</td>
                <td>${row.recoverNeeded == null ? (row.below ? 'Cannot recover' : '-') : (row.recoverNeeded > 0 ? row.recoverNeeded : '-')}</td>
            </tr>
        `).join('');
    }

    function renderAttendanceTable(summary) {
        const tbody = document.getElementById('attendanceTableBody');
        if (!tbody) return;

        tbody.innerHTML = summary.map((subject) => {
            const presentCount = Number(subject.present_count || 0);
            const totalCount = Number(subject.total_classes || 0);
            const percentage = subject.percentage != null
                ? Number(subject.percentage)
                : (totalCount > 0 ? Number(((presentCount / totalCount) * 100).toFixed(2)) : 0);
            const hasClasses = totalCount > 0;
            const status = !hasClasses ? 'No classes' : percentage >= 75 ? 'Good' : percentage >= 65 ? 'Warning' : 'Critical';
            // status-success/-danger are the shared badge classes (app.css);
            // status-good/-critical were never defined anywhere.
            const statusClass = !hasClasses ? '' : percentage >= 75 ? 'status-success' : percentage >= 65 ? 'status-warning' : 'status-danger';

            return `
                <tr>
                    <td><strong>${escapeHtml(subject.subject_code || 'N/A')}</strong></td>
                    <td>${escapeHtml(subject.subject || 'Unknown')}</td>
                    <td>${presentCount}</td>
                    <td>${totalCount}</td>
                    <td><strong>${hasClasses ? `${percentage.toFixed(2)}%` : '--'}</strong></td>
                    <td><span class="badge${statusClass ? ` ${statusClass}` : ''}">${status}</span></td>
                </tr>
            `;
        }).join('');

        attachAttendanceCsvExport(summary);
    }

    function attachAttendanceCsvExport(summary) {
        const headerEl = document.querySelector('#attendanceTableBody')?.closest('.table-responsive')?.previousElementSibling;
        if (!summary.length || !headerEl || !headerEl.classList.contains('section-header-formal') || document.getElementById('exportAttendanceCsv')) return;

        const btn = document.createElement('button');
        btn.id = 'exportAttendanceCsv';
        btn.type = 'button';
        btn.textContent = 'Export CSV';
        btn.className += ' btn btn-outline btn-sm';
        btn.addEventListener('click', () => {
            const rows = [['Subject Code', 'Subject Name', 'Present', 'Total Classes', 'Percentage']];
            summary.forEach((s) => rows.push([s.subject_code || '', s.subject || '', Number(s.present_count || 0), Number(s.total_classes || 0), (Number(s.present_count || 0) / Math.max(Number(s.total_classes || 0), 1) * 100).toFixed(2)]));
            const safeCsv = (v) => {
                const s = String(v ?? '');
                const neutralized = /^\s*[=+\-@]/.test(s) ? `'${s}` : s;
                return `"${neutralized.replace(/"/g, '""')}"`;
            };
            const csv = rows.map((row) => row.map(safeCsv).join(',')).join('\n');
            const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
            const link = document.createElement('a');
            link.href = url;
            link.download = 'attendance.csv';
            link.click();
            URL.revokeObjectURL(url);
        });
        headerEl.appendChild(btn);
    }

    function setText(id, value) {
        const element = document.getElementById(id);
        if (element) {
            element.textContent = value;
        }
    }

    function escapeHtml(value) {
        if (APP.sanitize) return APP.sanitize(String(value || ''));
        // Never fall back to raw text in an innerHTML template.
        return String(value || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }
})();
