// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('student')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires student role');
  }
})();

// Student Hostel Menu Page
(function() {
    'use strict';

    let selectedDate = new Date();
    // Monotonic request id + abort handle: rapid date switching must
    // never let a slower earlier response overwrite the latest selection.
    let menuRequestSeq = 0;
    let menuAbortController = null;

    function esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function init() {
        setupEventListeners();
        setTodayDate();
        loadMenu();
    }

    function formatLocalDate(date) {
        const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
        const year = d.getFullYear();
        const month = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }

    function setTodayDate() {
        const dateInput = document.getElementById('menuDate');
        const today = new Date();
        selectedDate = today;
        if (dateInput) {
            dateInput.value = formatLocalDate(today);
        }
    }

    function setupEventListeners() {
        // Date navigation
        const prevDayBtn = document.getElementById('prevDay');
        const nextDayBtn = document.getElementById('nextDay');
        const dateInput = document.getElementById('menuDate');

        if (prevDayBtn) {
            prevDayBtn.addEventListener('click', () => {
                selectedDate.setDate(selectedDate.getDate() - 1);
                if (dateInput) dateInput.value = formatLocalDate(selectedDate);
                loadMenu();
            });
        }

        if (nextDayBtn) {
            nextDayBtn.addEventListener('click', () => {
                selectedDate.setDate(selectedDate.getDate() + 1);
                if (dateInput) dateInput.value = formatLocalDate(selectedDate);
                loadMenu();
            });
        }

        if (dateInput) {
            dateInput.addEventListener('change', function() {
                const [y, m, d] = this.value.split('-').map(Number);
                const candidate = y && m && d ? new Date(y, m - 1, d) : null;
                // Reject empty/rolled-over dates (e.g. Feb 31 -> Mar 3) and
                // restore the input to the date whose menu is on screen.
                if (!candidate || Number.isNaN(candidate.getTime()) || formatLocalDate(candidate) !== this.value) {
                    this.value = formatLocalDate(selectedDate);
                    return;
                }
                selectedDate = candidate;
                loadMenu();
            });
        }

        const retryBtn = document.getElementById('menuRetryBtn');
        if (retryBtn) {
            retryBtn.addEventListener('click', () => loadMenu());
        }
    }

    function setRetryVisible(visible) {
        const retryBtn = document.getElementById('menuRetryBtn');
        if (retryBtn) retryBtn.hidden = !visible;
    }

    function setMenuBusy(busy) {
        const menuSection = document.getElementById('menuSection');
        if (menuSection) menuSection.setAttribute('aria-busy', String(busy));
    }

    // Badge + heading always describe the date being requested/shown, in
    // every state (loading, menu, no-menu, error) -- previously the badge
    // kept the previous date on error and the heading always said "Today".
    function updateMenuDateContext(date) {
        const badge = document.getElementById('menuDateBadge');
        if (badge) {
            badge.textContent = date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
        }
        const heading = document.getElementById('menuHeading');
        if (heading) {
            heading.textContent = formatLocalDate(date) === formatLocalDate(new Date())
                ? 'Today’s Menu'
                : `Menu for ${date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}`;
        }
    }

    function showMenuLoading(date) {
        updateMenuDateContext(date);
        setMenuBusy(true);
        setRetryVisible(false);
        const menuContainer = document.getElementById('menuContainer');
        const noMenuMessage = document.getElementById('noMenuMessage');
        if (noMenuMessage) noMenuMessage.style.display = 'none';
        if (menuContainer) {
            menuContainer.style.display = 'block';
            menuContainer.innerHTML = '<div class="empty-state"><div class="loading-text">Loading menu…</div></div>';
        }
    }

    async function loadMenu() {
        const requestSeq = ++menuRequestSeq;
        if (menuAbortController && typeof menuAbortController.abort === 'function') {
            menuAbortController.abort();
        }
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        menuAbortController = controller;
        const isLatest = () => requestSeq === menuRequestSeq;

        // Capture the date at request time: labels rendered when the
        // response arrives must describe this request, not whatever the
        // user has since selected.
        const requestDate = new Date(selectedDate.getTime());
        const dateStr = formatLocalDate(requestDate);

        showMenuLoading(requestDate);

        try {
            const token = APP.Storage.get('accessToken');
            const apiBase = String((typeof APP !== 'undefined' && APP.API_URL) || '/api').replace(/\/+$/, '');
            const fetchOptions = {
                headers: {
                    'Authorization': `Bearer ${token}`
                }
            };
            if (controller) fetchOptions.signal = controller.signal;

            const response = await fetch(`${apiBase}/hostel/menu?date=${dateStr}`, fetchOptions);
            if (!isLatest()) return;

            if (!response.ok) {
                throw new Error('Failed to load menu');
            }

            const data = await response.json();
            if (!isLatest()) return;

            if (!data || !Array.isArray(data.data)) {
                throw new Error('Malformed menu response');
            }

            displayMenu(data.data, requestDate);
        } catch (error) {
            // Superseded/aborted request: a newer selection owns the UI now.
            if (!isLatest()) return;
            console.error('Error loading menu:', error);
            showNoMenuMessage('Menu could not be loaded', requestDate);
            if (window.APP && window.APP.showToast) window.APP.showToast('Could not load the hostel menu. Please try again later.', 'error');
        } finally {
            if (isLatest()) setMenuBusy(false);
        }
    }

    function displayMenu(menuData, requestDate) {
        const menuContainer = document.getElementById('menuContainer');
        const menuSection = document.getElementById('menuSection');
        const noMenuMessage = document.getElementById('noMenuMessage');

        const items = Array.isArray(menuData) ? menuData : [];
        if (items.length === 0) {
            showNoMenuMessage(undefined, requestDate);
            return;
        }

        const mealTypes = {
            'breakfast': ' Breakfast',
            'lunch': ' Lunch',
            'snacks': ' Snacks',
            'dinner': ' Dinner'
        };

        let html = '';
        // Null-prototype map: a meal_type of "__proto__" must become a
        // normal group key, not mutate/throw via Object.prototype.
        const groupedMenu = Object.create(null);

        // Group by meal type, skipping blank items
        items.forEach(item => {
            if (!item || typeof item !== 'object') return;
            const text = item.menu_items || item.description;
            if (text === null || text === undefined || String(text).trim() === '') return;
            const key = String(item.meal_type || '').trim();
            if (!groupedMenu[key]) {
                groupedMenu[key] = [];
            }
            groupedMenu[key].push(item);
        });

        function mealCardHtml(label, mealItems) {
            return `
                    <div class="meal-card">
                        <div class="meal-type">${esc(label)}</div>
                        <div class="meal-items">
                            ${mealItems.map(item =>
                                `<div class="meal-item">${esc(item.menu_items || item.description)}</div>`
                            ).join('')}
                        </div>
                    </div>
                `;
        }

        // Create meal cards in canonical order, then any other meal types
        // the server returns (previously silently dropped).
        Object.keys(mealTypes).forEach(mealType => {
            if (groupedMenu[mealType]) {
                html += mealCardHtml(mealTypes[mealType], groupedMenu[mealType]);
            }
        });
        Object.keys(groupedMenu).forEach(mealType => {
            if (!Object.prototype.hasOwnProperty.call(mealTypes, mealType)) {
                const label = mealType ? `${mealType.charAt(0).toUpperCase()}${mealType.slice(1)}` : 'Meal';
                html += mealCardHtml(label, groupedMenu[mealType]);
            }
        });

        if (!html) {
            showNoMenuMessage(undefined, requestDate);
            return;
        }

        // Hide no menu message and show menu
        if (noMenuMessage) noMenuMessage.style.display = 'none';
        if (menuSection) menuSection.style.display = 'block';
        if (menuContainer) menuContainer.style.display = 'block';
        setRetryVisible(false);
        updateMenuDateContext(
            requestDate instanceof Date && !Number.isNaN(requestDate.getTime()) ? requestDate : selectedDate
        );

        if (menuContainer) {
            menuContainer.innerHTML = html;
        }
    }

    function showNoMenuMessage(message, requestDate) {
        const menuSection = document.getElementById('menuSection');
        const menuContainer = document.getElementById('menuContainer');
        const noMenuMessage = document.getElementById('noMenuMessage');
        const selectedDateEl = document.getElementById('selectedDate');
        const labelDate = requestDate instanceof Date && !Number.isNaN(requestDate.getTime()) ? requestDate : selectedDate;

        // #noMenuMessage lives inside #menuSection, so hide the menu list
        // itself instead of the section that contains the message.
        if (menuContainer) menuContainer.style.display = 'none';
        if (menuSection) menuSection.style.display = 'block';
        if (noMenuMessage) noMenuMessage.style.display = 'block';

        // Retry affordance only for the error state -- "no menu published"
        // is not a failure the user can retry through.
        setRetryVisible(Boolean(message));
        updateMenuDateContext(labelDate);

        if (selectedDateEl) {
            const dateStr = labelDate.toLocaleDateString('en-US', {
                weekday: 'long',
                year: 'numeric',
                month: 'long',
                day: 'numeric'
            });
            selectedDateEl.textContent = dateStr;
        }

        if (noMenuMessage) {
            const label = noMenuMessage.querySelector('.empty-state-label');
            if (label) label.textContent = message || 'No Menu Published';

            // Keep the explanatory sentence in step with the label without
            // dropping the date span it contains.
            const paragraph = noMenuMessage.querySelector('p');
            if (paragraph && paragraph.childNodes.length >= 3) {
                const firstText = paragraph.childNodes[0];
                const lastText = paragraph.childNodes[paragraph.childNodes.length - 1];
                if (firstText.nodeType === 3) {
                    firstText.textContent = message ? 'The hostel menu could not be loaded for ' : 'No hostel menu has been published on ';
                }
                if (lastText.nodeType === 3) {
                    lastText.textContent = message ? '. Please try again later.' : ' yet. Please check back later.';
                }
            }
        }
    }

    // Initialize when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
