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

    const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    let timetableState = null;

    document.addEventListener('DOMContentLoaded', async () => {
        if (typeof NavLoader !== 'undefined') {
            await NavLoader.load('student', 'timetable');
        }

        await loadTimetable();
    });

    async function loadTimetable() {
        let serverData = null;
        let loadFailed = false;

        try {
            const response = await APP.API.get('/soa/me');
            serverData = response?.data || null;
        } catch (error) {
            loadFailed = true;
            console.error('Failed to load timetable from server:', error);
        }

        if (serverData) {
            await offlineCachePut('timetable', serverData);
        } else {
            const cachedSnapshot = await offlineCacheGet('timetable');
            if (cachedSnapshot && buildTimetableModel(cachedSnapshot)) {
                serverData = cachedSnapshot;
                await showCachedBadge();
            }
        }

        // Fall back to locally-cached portal data when the server has no data
        // (covers server restart + in-memory cache eviction before SQL was populated).
        if (!serverData && !buildTimetableModel(serverData)) {
            const user = APP.Storage.get('user') || {};
            const localPortalData = user.portalData || null;
            if (localPortalData && (localPortalData.timetable || localPortalData.raw?.sections?.timetable)) {
                serverData = localPortalData;
            }
        }

        const data = serverData;
        const model = buildTimetableModel(data);

        if (!model) {
            // A failed load with no cache/local fallback is not "not imported":
            // say so (and skip the portal reconnect CTA, which cannot fix it).
            if (loadFailed) {
                showEmptyTimetable('Couldn\u2019t load your timetable right now. Please try again in a moment.', false);
            } else {
                showEmptyTimetable('No imported timetable is saved for this account yet.');
            }
            return;
        }

        timetableState = {
            model,
            profile: data?.profile || {}
        };

        renderTimetableTable(model);
        renderTodaySchedule(model);
        updateStats(model);
        renderInsightsLine(model);
    }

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
        const hero = document.querySelector('.page-hero .hero-content-inline');
        if (!hero || document.getElementById('timetableCacheBadge')) return;
        const stamp = await offlineCacheStamp('timetable');
        const badge = document.createElement('div');
        badge.id = 'timetableCacheBadge';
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

    function istFormatter(options) {
        return new Intl.DateTimeFormat('en-US', Object.assign({ timeZone: 'Asia/Kolkata' }, options));
    }

    function istDayName() {
        const fallback = DAY_NAMES[new Date().getDay()];
        try {
            const part = istFormatter({ weekday: 'long' }).formatToParts(new Date()).find((item) => item.type === 'weekday');
            return part && DAY_NAMES.includes(part.value) ? part.value : fallback;
        } catch (_) {
            return fallback;
        }
    }

    function istMinutesOfDay() {
        try {
            const parts = istFormatter({ hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(new Date());
            const hourPart = parts.find((item) => item.type === 'hour');
            const minutePart = parts.find((item) => item.type === 'minute');
            const hour = Number(hourPart && hourPart.value);
            const minute = Number(minutePart && minutePart.value);
            if (Number.isFinite(hour) && Number.isFinite(minute)) {
                return (hour % 24) * 60 + minute;
            }
        } catch (_) { }
        const now = new Date();
        return now.getHours() * 60 + now.getMinutes();
    }

    function reconnectCtaHtml() {
        return '<a class="reconnect-cta" href="/connect-portal.html">Reconnect SOA portal</a>';
    }

    function buildTimetableModel(data) {
        const rawSection = data?.raw?.sections?.timetable || null;
        const rawTable = Array.isArray(rawSection?.tables)
            ? rawSection.tables.find((table) => Array.isArray(table.rows) && table.rows.length)
            : null;

        if (rawTable) {
            const headers = Array.isArray(rawTable.headers) && rawTable.headers.length
                ? rawTable.headers.map((header) => String(header || '').trim())
                : Array.from({ length: Math.max(...rawTable.rows.map((row) => Array.isArray(row) ? row.length : 0), 0) }, (_, index) => `Column ${index + 1}`);
            const rows = rawTable.rows
                .filter((row) => Array.isArray(row) && row.some((cell) => hasText(cell)))
                .map((row) => headers.map((_, index) => String(row[index] || '').trim()));

            if (rows.length) {
                return { headers, rows, source: 'raw_section' };
            }
        }

        const timetable = Array.isArray(data?.timetable) ? data.timetable : [];
        if (!timetable.length) {
            return null;
        }

        if (Array.isArray(timetable[0])) {
            const width = Math.max(...timetable.map((row) => Array.isArray(row) ? row.length : 0), 0);
            return {
                headers: Array.from({ length: width }, (_, index) => `Column ${index + 1}`),
                rows: timetable.map((row) => Array.from({ length: width }, (_, index) => String((row || [])[index] || '').trim())),
                source: 'normalized_rows'
            };
        }

        const headers = Array.from(timetable.reduce((set, row) => {
            Object.keys(row || {}).forEach((key) => set.add(key));
            return set;
        }, new Set()));

        if (!headers.length) {
            return null;
        }

        return {
            headers,
            rows: timetable.map((row) => headers.map((header) => String(row?.[header] || '').trim())),
            source: 'normalized_objects'
        };
    }

    function renderTimetableTable(model) {
        const table = document.getElementById('timetableTable');
        if (!table) return;

        const currentDay = istDayName();
        const currentDayIndex = findDayIndex(model.headers, currentDay);
        // Row-oriented tables carry the day in the first column, not a header,
        // so today is a row there. (Previously nothing was highlighted.)
        const todayRowIndex = currentDayIndex === -1
            ? model.rows.findIndex((row) => canonicalDayName(row[0]) === currentDay)
            : -1;

        table.innerHTML = `
            <caption>Weekly class timetable</caption>
            <thead>
                <tr>
                    ${model.headers.map((header, index) => `
                        <th scope="col"${index === currentDayIndex ? ' class="today-column" aria-current="date"' : ''}>
                            ${escapeHtml(header)}
                        </th>
                    `).join('')}
                </tr>
            </thead>
            <tbody>
                ${model.rows.map((row, rowIndex) => `
                    <tr>
                        ${row.map((cell, index) => renderTableCell(cell, index === currentDayIndex || rowIndex === todayRowIndex)).join('')}
                    </tr>
                `).join('')}
            </tbody>
        `;
    }

    function renderTableCell(value, isTodayColumn) {
        const text = String(value || '').trim();
        const baseClass = isTodayColumn ? ' class-cell current-day-cell' : 'class-cell';

        if (!hasText(text)) {
            return '<td>-</td>';
        }

        if (/^(-|break|lunch|free)$/i.test(text)) {
            return `<td>${escapeHtml(text)}</td>`;
        }

        return `<td class="${baseClass}">${escapeHtml(text)}</td>`;
    }

    function renderTodaySchedule(model) {
        const todaySchedule = document.getElementById('todaySchedule');
        const todayDate = document.getElementById('todayDate');
        const currentClassName = document.getElementById('currentClassName');
        if (!todaySchedule) return;

        const today = istDayName();
        if (todayDate) {
            todayDate.textContent = new Date().toLocaleDateString('en-IN', {
                timeZone: 'Asia/Kolkata',
                weekday: 'long',
                day: 'numeric',
                month: 'short',
                year: 'numeric'
            });
        }

        const entries = extractTodayEntries(model, today);
        if (!entries.length) {
            todaySchedule.innerHTML = '<div class="schedule-item"><div>No saved classes are available for today.</div></div>';
            if (currentClassName) {
                currentClassName.textContent = 'No class now';
            }
            return;
        }

        const now = istMinutesOfDay();
        const activeEntry = entries.find((entry) => entry.startTime != null && entry.endTime != null && now >= entry.startTime && now < entry.endTime);
        const nextEntry = activeEntry ? null : entries.find((entry) => entry.startTime != null && entry.startTime > now);
        if (currentClassName) {
            currentClassName.textContent = activeEntry?.subject || nextEntry?.subject || 'No class now';
        }

        todaySchedule.innerHTML = entries.map((entry) => `
            <div class="schedule-item">
                <div style="min-width: 140px;">
                    <strong>${escapeHtml(entry.timeLabel || 'Saved slot')}</strong>
                </div>
                <div style="flex: 1;">
                    <div class="class-name">${escapeHtml(entry.subject || 'Saved class')}</div>
                    <div class="class-room">${escapeHtml(entry.details || entry.rawText)}</div>
                </div>
            </div>
        `).join('');
    }

    function updateStats(model) {
        const today = istDayName();
        const todayEntries = extractTodayEntries(model, today);
        const allEntries = extractAllEntries(model);
        const uniqueSubjects = new Set(allEntries.map((entry) => entry.subjectCode || entry.subject).filter(Boolean));
        const now = istMinutesOfDay();
        const nextEntry = todayEntries.find((entry) => entry.startTime != null && entry.startTime > now);

        setText('todayClasses', String(todayEntries.length));
        setText('weeklyClasses', String(allEntries.length));
        setText('totalSubjects', String(uniqueSubjects.size));
        setText('nextClassTime', nextEntry?.timeLabel || '--');
    }

    // Day-attached entries for window.TimetableInsights (loaded by the page;
    // see timetable-insights.js). parseTimetableCell carries no day, so the
    // day is taken from the header/row label here, mirroring extractAllEntries
    // orientation rules. Slot labels become time hints so cells without their
    // own time range still get start/end times.
    function buildInsightEntries(model) {
        const entries = [];
        const push = (entry, day) => {
            if (entry) entries.push(Object.assign({}, entry, { day }));
        };
        const dayHeaderIndexes = model.headers
            .map((header, index) => ({ header, index }))
            .filter(({ header, index }) => canonicalDayName(header) !== null
                && findDayIndex(model.headers, header) === index);
        if (dayHeaderIndexes.length) {
            const hasLabelColumn = canonicalDayName(model.headers[0]) === null;
            dayHeaderIndexes.forEach(({ header, index }) => {
                model.rows.forEach((row) => {
                    push(parseTimetableCell(row[index], hasLabelColumn ? timeRangeHint(row[0]) : undefined), header);
                });
            });
            return entries;
        }
        model.rows.forEach((row) => {
            const day = canonicalDayName(row[0]);
            if (!day) return;
            row.slice(1).forEach((cell, index) => {
                push(parseTimetableCell(cell, timeRangeHint(model.headers[index + 1])), day);
            });
        });
        return entries;
    }

    function formatMinutesClock(minutes) {
        const safe = Math.max(0, Math.min(1440, Math.floor(minutes) || 0));
        return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
    }

    // Additive only: guarded, textContent-rendered, and a no-op (line stays
    // hidden) when the insights script failed to load or no entries carry
    // usable times. `now` uses the IST helpers, not the local clock that
    // TimetableInsights would use for a Date argument.
    function renderInsightsLine(model) {
        try {
            const line = document.getElementById('timetableInsightsLine');
            const insights = typeof window !== 'undefined' ? window.TimetableInsights : null;
            if (!line || !insights || typeof insights.nextClass !== 'function' || typeof insights.findClashes !== 'function') {
                return;
            }
            const entries = buildInsightEntries(model);
            if (!entries.length) return;
            const next = insights.nextClass(entries, { day: istDayName(), minutes: istMinutesOfDay() });
            const clashes = insights.findClashes(entries);
            const parts = [];
            if (next) {
                const when = next.daysAhead === 0 ? 'today'
                    : next.daysAhead === 1 ? 'tomorrow'
                        : `${next.day}, in ${next.daysAhead} days`;
                parts.push(`Next class: ${next.subject || 'Unnamed class'} at ${formatMinutesClock(next.start)} (${when})`);
            }
            if (clashes && clashes.length) {
                parts.push(`${clashes.length} overlapping ${clashes.length === 1 ? 'class' : 'classes'}`);
            }
            // Free study slots today only (default 08:00-22:00 window, >=60m).
            if (typeof insights.findFreeSlots === 'function') {
                const freeSlots = insights.findFreeSlots(entries, { day: istDayName() });
                if (freeSlots && freeSlots.length) {
                    const freeLine = typeof insights.formatFreeSlots === 'function'
                        ? insights.formatFreeSlots(freeSlots)
                        : '';
                    if (freeLine) parts.push(freeLine);
                }
            }
            if (!parts.length) return;
            line.textContent = parts.join(' \u00b7 ');
            line.hidden = false;
        } catch (_) {
            // Insights must never break the timetable itself.
        }
    }

    function extractAllEntries(model) {
        // Column-oriented (day names as headers): count only the day columns
        // (first occurrence of each day). Label columns (time slots, serials)
        // and the day names themselves are not classes. The previous loop
        // iterated every column — findDayIndex(headers, header) is the
        // header's own index for unique headers — so day/time labels were
        // counted and the row-oriented branch below was effectively dead.
        const dayHeaderIndexes = model.headers
            .map((header, index) => ({ header, index }))
            .filter(({ header, index }) => canonicalDayName(header) !== null
                && findDayIndex(model.headers, header) === index);
        if (dayHeaderIndexes.length) {
            return dayHeaderIndexes.flatMap(({ index }) => model.rows
                .map((row) => parseTimetableCell(row[index]))
                .filter(Boolean));
        }

        // Row-oriented tables (day name in the first column, as handled by
        // extractTodayEntries): count only the class cells in those rows, so
        // the day labels themselves are not counted as classes/subjects.
        const rowOriented = model.rows.filter((row) => canonicalDayName(row[0]) !== null);
        if (rowOriented.length) {
            return rowOriented
                .flatMap((row) => row.slice(1).map((cell) => parseTimetableCell(cell)))
                .filter(Boolean);
        }

        return model.rows
            .flatMap((row) => row.map((cell) => parseTimetableCell(cell)))
            .filter(Boolean);
    }

    function extractTodayEntries(model, today) {
        const headerDayIndex = findDayIndex(model.headers, today);
        if (headerDayIndex !== -1) {
            // Column-oriented rows carry the slot in column 0 (when that
            // column is not itself a day column); pass it as the time hint
            // so entries get times instead of timeless "Saved slot" labels.
            const hasLabelColumn = canonicalDayName(model.headers[0]) === null;
            return model.rows
                .map((row) => parseTimetableCell(row[headerDayIndex], hasLabelColumn ? timeRangeHint(row[0]) : undefined))
                .filter(Boolean);
        }

        const canonicalToday = canonicalDayName(today) || today;
        const rowForToday = model.rows.find((row) => canonicalDayName(row[0]) === canonicalToday);
        if (!rowForToday) {
            return [];
        }

        return rowForToday
            .slice(1)
            .map((cell, index) => parseTimetableCell(cell, model.headers[index + 1]))
            .filter(Boolean);
    }

    function parseTimetableCell(text, labelHint) {
        const rawText = String(text || '').replace(/\s+/g, ' ').trim();
        if (!hasText(rawText) || /^(-|break|lunch|free)$/i.test(rawText)) {
            return null;
        }

        const timeRangePattern = /(\d{1,2}:\d{2}\s*(?:AM|PM)?)\s*(?:to|-)\s*(\d{1,2}:\d{2}\s*(?:AM|PM)?)/i;
        const timeMatch = rawText.match(timeRangePattern)
            || (labelHint ? String(labelHint).match(timeRangePattern) : null);
        const subjectCodeMatch = rawText.match(/\b[A-Z]{2,}\d{3,}[A-Z]?\b/);
        const roomMatch = rawText.match(/\b[A-Z]-\d+(?:\/[A-Z ]+)?\b|\bCLASS ROOM\b|\bLAB\b/i);
        const timeLabel = timeMatch ? `${timeMatch[1]} - ${timeMatch[2]}` : (labelHint || null);
        const startTime = timeMatch ? parseTodayTime(timeMatch[1]) : null;
        const endTime = timeMatch ? parseTodayTime(timeMatch[2]) : null;
        const withoutTime = timeMatch ? rawText.replace(timeMatch[0], '').trim() : rawText;
        const subject = subjectCodeMatch ? subjectCodeMatch[0] : withoutTime.slice(0, 80);
        // A cell holding only a time range (e.g. a slot label swept up by a
        // column count) has no class in it; don't count/show it as one.
        if (!subject) {
            return null;
        }

        return {
            rawText,
            timeLabel,
            startTime,
            endTime,
            subject,
            subjectCode: subjectCodeMatch ? subjectCodeMatch[0] : null,
            details: roomMatch ? `${withoutTime} | ${roomMatch[0]}` : withoutTime
        };
    }

    function parseTodayTime(value) {
        const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
        if (!match) return null;

        let hours = Number(match[1]);
        const minutes = Number(match[2]);
        const meridian = (match[3] || '').toUpperCase();

        if (minutes > 59) return null;
        if (meridian) {
            if (hours < 1 || hours > 12) return null;
        } else if (hours > 23 && !(hours === 24 && minutes === 0)) {
            return null;
        }

        if (meridian === 'PM' && hours < 12) {
            hours += 12;
        } else if (meridian === 'AM' && hours === 12) {
            hours = 0;
        }

        return hours * 60 + minutes;
    }

    function showEmptyTimetable(message, showReconnect = true) {
        const cta = showReconnect ? reconnectCtaHtml() : '';
        const table = document.getElementById('timetableTable');
        if (table) {
            table.innerHTML = `
                <caption>Weekly class timetable</caption>
                <tbody>
                    <tr><td style="text-align:center; padding:3rem;">${escapeHtml(message)}${cta ? `<div>${cta}</div>` : ''}</td></tr>
                </tbody>
            `;
        }

        const todaySchedule = document.getElementById('todaySchedule');
        if (todaySchedule) {
            todaySchedule.innerHTML = `<div class="schedule-item"><div>${escapeHtml(message)}${cta ? `<br>${cta}` : ''}</div></div>`;
        }

        const todayDate = document.getElementById('todayDate');
        if (todayDate) {
            todayDate.textContent = new Date().toLocaleDateString('en-IN', {
                timeZone: 'Asia/Kolkata',
                weekday: 'long',
                day: 'numeric',
                month: 'short',
                year: 'numeric'
            });
        }

        setText('todayClasses', '--');
        setText('nextClassTime', '--');
        setText('weeklyClasses', '--');
        setText('totalSubjects', '--');
        setText('currentClassName', 'No class now');
    }

    // Full day name for a label ('Monday', 'Mon.', '"monday"'), or null.
    // Mirrors the abbreviation handling in timetable-insights.js; portal
    // headers/first columns are not always spelled out in full.
    const DAY_ABBREVIATIONS = {
        sun: 'Sunday', mon: 'Monday', tue: 'Tuesday', tues: 'Tuesday',
        wed: 'Wednesday', thu: 'Thursday', thur: 'Thursday', thurs: 'Thursday',
        fri: 'Friday', sat: 'Saturday'
    };

    function canonicalDayName(value) {
        const key = normalizeLabel(value);
        if (!key) return null;
        const full = DAY_NAMES.find((day) => normalizeLabel(day) === key);
        if (full) return full;
        return DAY_ABBREVIATIONS[key] || null;
    }

    function findDayIndex(headers, dayName) {
        const targetDay = canonicalDayName(dayName);
        return headers.findIndex((header) => (targetDay
            ? canonicalDayName(header) === targetDay
            : normalizeLabel(header) === normalizeLabel(dayName)));
    }

    function timeRangeHint(value) {
        const text = String(value || '').trim();
        return /\d{1,2}:\d{2}/.test(text) ? text : undefined;
    }

    function normalizeLabel(value) {
        return String(value || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '');
    }

    function hasText(value) {
        return Boolean(String(value || '').trim());
    }

    function setText(id, value) {
        const element = document.getElementById(id);
        if (element) {
            element.textContent = value;
        }
    }

    function escapeHtml(value) {
        const text = String(value || '');
        if (typeof APP !== 'undefined' && APP && typeof APP.sanitize === 'function') {
            return APP.sanitize(text);
        }
        // Never fall back to raw text: timetable cells are portal-scraped
        // strings interpolated into innerHTML below.
        return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    // The .ics feed needs the Bearer token, which a plain <a download> cannot send.
    window.downloadCalendarFile = async function downloadCalendarFile() {
        try {
            const apiBase = String((typeof APP !== 'undefined' && APP.API_URL) || '/api').replace(/\/+$/, '');
            await APP.downloadWithAuth(`${apiBase}/calendar.ics`, 'iterasn-timetable.ics');
        } catch (error) {
            notifyCalendar(error.message || 'Could not download the calendar file', 'error');
        }
    };

    function notifyCalendar(message, type) {
        if (typeof showToast === 'function') showToast(message, type);
        else if (window.Toast && typeof window.Toast.show === 'function') window.Toast.show({ type, message });
    }

    async function requestSubscription(path) {
        const response = await APP.API.post(path, {});
        const data = response?.data;
        if (!data?.url) throw new Error('The server did not return a calendar link');
        document.getElementById('calendarSubscribeUrl').value = data.url;
        const webcalLink = document.getElementById('calendarSubscribeWebcal');
        if (webcalLink) {
            // The subscription URL is a server string assigned to a clickable
            // href: esc() cannot help here, so allowlist the protocol instead
            // (a javascript:/data: URL must never reach the anchor).
            const subscribeUrl = String(data.webcalUrl || data.url || '');
            let allowedProtocol = '';
            try { allowedProtocol = new URL(subscribeUrl).protocol; } catch (_) { }
            if (['http:', 'https:', 'webcal:'].includes(allowedProtocol)) {
                webcalLink.href = subscribeUrl;
                webcalLink.hidden = false;
            } else {
                webcalLink.hidden = true;
            }
        }
        return response;
    }

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            const modal = document.getElementById('calendarSubscribeModal');
            if (modal && modal.style.display === 'flex') {
                window.closeCalendarSubscription();
            }
        }
    });

    document.getElementById('calendarSubscribeModal')?.addEventListener('click', (event) => {
        if (event.target && event.target.id === 'calendarSubscribeModal') {
            window.closeCalendarSubscription();
        }
    });

    window.openCalendarSubscription = async function openCalendarSubscription() {
        try {
            await requestSubscription('/calendar.ics/subscription');
            document.getElementById('calendarSubscribeModal').style.display = 'flex';
        } catch (error) {
            notifyCalendar(error.message || 'Could not create a calendar link', 'error');
        }
    };

    window.closeCalendarSubscription = function closeCalendarSubscription() {
        document.getElementById('calendarSubscribeModal').style.display = 'none';
    };

    window.copyCalendarSubscription = async function copyCalendarSubscription() {
        const input = document.getElementById('calendarSubscribeUrl');
        try {
            await navigator.clipboard.writeText(input.value);
            notifyCalendar('Calendar link copied', 'success');
        } catch (_) {
            input.select();
            notifyCalendar('Press Ctrl+C to copy the selected link', 'info');
        }
    };

    window.resetCalendarSubscription = async function resetCalendarSubscription() {
        if (!window.confirm('Reset the calendar link? Calendars already subscribed will stop updating until you add the new link.')) {
            return;
        }
        try {
            const response = await requestSubscription('/calendar.ics/subscription/reset');
            notifyCalendar(response.message || 'Calendar link reset', 'success');
        } catch (error) {
            notifyCalendar(error.message || 'Could not reset the calendar link', 'error');
        }
    };

    window.downloadTimetable = function downloadTimetable() {
        const table = document.getElementById('timetableTable');
        if (!table || !timetableState) {
            if (typeof Toast !== 'undefined') {
                Toast.warning('No saved timetable is available to download.', 'Unavailable');
            }
            return;
        }

        const html = `
            <!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8">
                <title>Saved Timetable Snapshot</title>
                <style>
                    body { font-family: Arial, sans-serif; padding: 24px; }
                    table { width: 100%; border-collapse: collapse; }
                    th, td { border: 1px solid #ccc; padding: 8px; vertical-align: top; }
                    th { background: #f4f4f4; }
                </style>
            </head>
            <body>
                <h1>Saved SOA Timetable Snapshot</h1>
                <p>Generated from the latest imported SOA data.</p>
                ${table.outerHTML}
            </body>
            </html>
        `;

        const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'saved-soa-timetable.html';
        anchor.click();
        URL.revokeObjectURL(url);
    };
})();
