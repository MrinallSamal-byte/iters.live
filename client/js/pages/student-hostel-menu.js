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

    let selectedBlock = 'A';
    let selectedDate = new Date();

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
        // Block selection
        const blockTabs = document.querySelectorAll('.block-tab');
        blockTabs.forEach(tab => {
            tab.addEventListener('click', function() {
                blockTabs.forEach(t => t.classList.remove('active'));
                this.classList.add('active');
                selectedBlock = this.dataset.block;
                loadMenu();
            });
        });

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
                if (!this.value) return;
                const [y, m, d] = this.value.split('-').map(Number);
                if (y && m && d) {
                    selectedDate = new Date(y, m - 1, d);
                    loadMenu();
                }
            });
        }
    }

    async function loadMenu() {
        try {
            const token = APP.Storage.get('accessToken');
            const dateStr = formatLocalDate(selectedDate);
            
            const response = await fetch(`/api/hostel/menu?date=${dateStr}`, {
                headers: {
                    'Authorization': `Bearer ${token}`
                }
            });

            if (!response.ok) {
                throw new Error('Failed to load menu');
            }

            const data = await response.json();
            displayMenu(data.data);
            const badge = document.getElementById('menuDateBadge');
            if (badge) {
                badge.textContent = selectedDate.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
            }
        } catch (error) {
            console.error('Error loading menu:', error);
            showNoMenuMessage('Menu could not be loaded');
            if (window.APP && window.APP.showToast) window.APP.showToast('Could not load the hostel menu. Please try again later.', 'error');
        }
    }

    function displayMenu(menuData) {
        const menuContainer = document.getElementById('menuContainer');
        const menuSection = document.getElementById('menuSection');
        const noMenuMessage = document.getElementById('noMenuMessage');

        if (!menuData || menuData.length === 0) {
            showNoMenuMessage();
            return;
        }

        // Hide no menu message and show menu
        if (noMenuMessage) noMenuMessage.style.display = 'none';
        if (menuSection) menuSection.style.display = 'block';
        if (menuContainer) menuContainer.style.display = 'block';

        const mealTypes = {
            'breakfast': ' Breakfast',
            'lunch': ' Lunch',
            'snacks': ' Snacks',
            'dinner': ' Dinner'
        };

        let html = '';
        const groupedMenu = {};

        // Group by meal type
        menuData.forEach(item => {
            if (!groupedMenu[item.meal_type]) {
                groupedMenu[item.meal_type] = [];
            }
            groupedMenu[item.meal_type].push(item);
        });

        // Create meal cards
        Object.keys(mealTypes).forEach(mealType => {
            if (groupedMenu[mealType]) {
                html += `
                    <div class="meal-card">
                        <div class="meal-type">${mealTypes[mealType]}</div>
                        <div class="meal-items">
                            ${groupedMenu[mealType].map(item => 
                                `<div class="meal-item">${esc(item.menu_items || item.description)}</div>`
                            ).join('')}
                        </div>
                    </div>
                `;
            }
        });

        if (menuContainer) {
            menuContainer.innerHTML = html || '<p>No menu items available for this date.</p>';
        }
    }

    function showNoMenuMessage(message) {
        const menuSection = document.getElementById('menuSection');
        const menuContainer = document.getElementById('menuContainer');
        const noMenuMessage = document.getElementById('noMenuMessage');
        const selectedBlockEl = document.getElementById('selectedBlock');
        const selectedDateEl = document.getElementById('selectedDate');

        // #noMenuMessage lives inside #menuSection, so hide the menu list
        // itself instead of the section that contains the message.
        if (menuContainer) menuContainer.style.display = 'none';
        if (menuSection) menuSection.style.display = 'block';
        if (noMenuMessage) noMenuMessage.style.display = 'block';
        
        if (selectedBlockEl) {
            selectedBlockEl.textContent = `Block ${selectedBlock}`;
        }
        
        if (selectedDateEl) {
            const dateStr = selectedDate.toLocaleDateString('en-US', {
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
            // dropping the block/date spans it contains.
            const paragraph = noMenuMessage.querySelector('p');
            if (paragraph && paragraph.childNodes.length >= 3) {
                const firstText = paragraph.childNodes[0];
                const lastText = paragraph.childNodes[paragraph.childNodes.length - 1];
                if (firstText.nodeType === 3) {
                    firstText.textContent = message ? 'The hostel menu could not be loaded for ' : 'No hostel menu has been published for ';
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
