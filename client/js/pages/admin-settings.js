// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('admin')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires admin role');
  }
})();

// Admin Settings Page JavaScript
console.log('Admin Settings Page Loaded');

(function () {
    'use strict';

    // Every settings form on admin-settings.html (see the tabbed interface)
    const SETTINGS_FORM_IDS = [
        'generalForm',
        'systemPrefsForm',
        'academicForm',
        'gradingForm',
        'emailNotifForm',
        'pushNotifForm',
        'securityForm',
        'appearanceForm'
    ];

    const FORMS_SELECTOR = SETTINGS_FORM_IDS.map((id) => `#${id}`).join(',');

    // Server contract (audited read-only): PUT /api/admin/settings accepts ONLY
    // the six keys in SETTINGS_METADATA (server/services/mobile-parity.service.js)
    // and rejects any other key with a 400, so this page must never send the
    // remaining form fields. They are disabled in the HTML (same precedent as
    // the Database-tab buttons) until the server accepts them. Map each
    // supported web field onto its server key; GET returns the same keys.
    const SERVER_KEY_BY_FIELD = {
        maintenance_mode: 'maintenanceMode',
        min_attendance: 'attendanceThreshold',
        email_announcements: 'announcementEmailEnabled',
        notification_digest: 'notificationDigest',
        payment_gateway_mode: 'paymentGatewayMode',
        android_min_version: 'androidMinVersion'
    };

    let warnedDbActionsUnavailable = false;
    let settingsLoaded = false;
    let settingsLoadFailed = false;
    let settingsSaving = false;

    function warnDbActionsUnavailable() {
        notify('Database maintenance actions are disabled: run backups and indexing from Firebase console.', 'info');
        if (!warnedDbActionsUnavailable) {
            warnedDbActionsUnavailable = true;
            console.warn('Database management actions are disabled: the server exposes no backup/restore/cache/optimize endpoints yet.');
        }
    }

    function notify(message, type) {
        if (window.Toast?.[type]) window.Toast[type](message);
        else if (window.Toast?.show) window.Toast.show({ type, message });
        else console.log(`[${type}] ${message}`);
    }

    function getForms() {
        return Array.from(document.querySelectorAll(FORMS_SELECTOR));
    }

    // ---- Collect / apply -------------------------------------------------

    // Flatten the server-supported fields across all forms into a server-keyed
    // object. Checkbox toggles are stored as true/false (the server requires
    // real booleans for its flags); the numeric threshold is sent as a Number
    // (server accepts 1-100 after its own coercion of numeric strings).
    function collectSettings() {
        const values = {};
        for (const form of getForms()) {
            for (const field of form.querySelectorAll('input[name], select[name], textarea[name]')) {
                const serverKey = SERVER_KEY_BY_FIELD[field.name];
                if (!serverKey) continue;
                if (field.type === 'checkbox') {
                    values[serverKey] = field.checked;
                } else if (field.type === 'number') {
                    values[serverKey] = Number(field.value);
                } else {
                    values[serverKey] = field.value;
                }
            }
        }
        return values;
    }

    // Values are written via .value/.checked only (never innerHTML), so a
    // stored string cannot break out of the input/select it lands in.
    function applySettings(values) {
        if (!values || typeof values !== 'object') return;
        for (const form of getForms()) {
            for (const field of form.querySelectorAll('input[name], select[name], textarea[name]')) {
                const serverKey = SERVER_KEY_BY_FIELD[field.name];
                if (!serverKey || !(serverKey in values)) continue;
                const saved = values[serverKey];
                if (field.type === 'checkbox') {
                    field.checked = saved === true || saved === 'true';
                } else {
                    field.value = saved == null ? '' : String(saved);
                }
            }
        }
    }

    // The endpoint returns an array of { key, value } items (values stringified
    // server-side); tolerate a plain object shape too.
    function toSettingsMap(data) {
        const map = {};
        if (Array.isArray(data)) {
            data.forEach((item) => { if (item && item.key) map[item.key] = item.value; });
        } else if (data && typeof data === 'object') {
            Object.assign(map, data);
        }
        return map;
    }

    // The server merges stored settings over its six demo defaults, so a
    // successful GET always carries settings. An empty/missing payload is
    // malformed for this page: treating it as loaded would let the baked-in
    // HTML defaults overwrite the server settings on the next save.
    function isUsableSettingsData(data) {
        if (!data || typeof data !== 'object') return false;
        return Array.isArray(data) ? data.length > 0 : Object.keys(data).length > 0;
    }

    // ---- Validation ------------------------------------------------------

    // The Save button lives outside every form, so clicking it bypasses native
    // validation entirely (Enter-submit does not). Re-run the forms' declared
    // constraints (types, min/max, required, pattern) before any PUT, and
    // surface the first invalid field — activating its tab first, since a
    // field in a hidden panel cannot be focused or shown a bubble.
    function focusFirstInvalidField() {
        for (const form of getForms()) {
            const invalid = Array.from(form.querySelectorAll('input, select, textarea'))
                .find((field) => !field.disabled && !field.checkValidity());
            if (!invalid) continue;
            const panel = invalid.closest('.tab-content');
            if (panel) {
                const tabButton = Array.from(document.querySelectorAll('.settings-tab[data-tab]'))
                    .find((tab) => `${tab.dataset.tab}-tab` === panel.id);
                if (tabButton) activateSettingsTab(tabButton);
            }
            invalid.focus();
            if (typeof invalid.reportValidity === 'function') invalid.reportValidity();
            return true;
        }
        return false;
    }

    function validateSettingsForms() {
        if (!getForms().some((form) => !form.checkValidity())) return true;
        focusFirstInvalidField();
        notify('Please correct the highlighted field, then save again.', 'error');
        return false;
    }

    // ---- Load / save -----------------------------------------------------

    async function loadSettings() {
        const saveBtn = document.getElementById('saveAllBtn');
        settingsLoadFailed = false;
        if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.textContent = 'Loading…';
        }
        let data;
        try {
            const res = await APP.API.get('/admin/settings');
            data = res?.data;
            if (!isUsableSettingsData(data)) {
                throw new Error('Malformed settings response');
            }
        } catch (err) {
            console.error('Error loading settings:', err);
            settingsLoaded = false;
            settingsLoadFailed = true;
            notify('Failed to load settings. Showing saved defaults — use "Retry loading settings" to try again.', 'error');
            // Turn #saveAllBtn into a retry affordance: enabled, but its click
            // re-runs loadSettings() (see handleSaveButtonClick) instead of
            // saving. Saving stays blocked via the settingsLoaded guard, so
            // baked HTML defaults still cannot overwrite server settings.
            if (saveBtn) {
                saveBtn.disabled = false;
                saveBtn.textContent = 'Retry loading settings';
            }
            return;
        }

        applySettings(toSettingsMap(data));
        settingsLoaded = true;
        settingsLoadFailed = false;
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.textContent = 'Save All Changes';
        }
    }

    async function saveAllSettings() {
        if (!settingsLoaded) {
            notify(settingsLoadFailed
                ? 'Settings failed to load — use "Retry loading settings" before saving.'
                : 'Settings are still loading — wait for them to load before saving.', 'error');
            return;
        }
        // Enter-submit during an in-flight PUT would otherwise fire a second
        // concurrent save (the disabled button cannot block form submits).
        if (settingsSaving) return;
        if (!validateSettingsForms()) return;
        const saveBtn = document.getElementById('saveAllBtn');
        if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving…';
        }
        settingsSaving = true;

        try {
            const res = await APP.API.put('/admin/settings', collectSettings());
            if (isUsableSettingsData(res?.data)) applySettings(toSettingsMap(res.data));
            notify('Settings saved successfully.', 'success');
        } catch (err) {
            console.error('Error saving settings:', err);
            notify(`Failed to save settings: ${err.message || 'request failed'}`, 'error');
        } finally {
            settingsSaving = false;
            if (saveBtn) {
                saveBtn.disabled = false;
                saveBtn.textContent = 'Save All Changes';
            }
        }
    }

    // #saveAllBtn is the primary action, and doubles as the retry affordance
    // after a failed load: while settingsLoadFailed its click re-runs
    // loadSettings() (which disables it with a loading label while retrying);
    // once settingsLoaded it saves as before. Form submits (Enter) always go
    // through saveAllSettings(), whose settingsLoaded guard still blocks them.
    function handleSaveButtonClick() {
        if (!settingsLoaded && settingsLoadFailed) {
            loadSettings();
            return;
        }
        saveAllSettings();
    }

    // ---- Tabs ------------------------------------------------------------

    function activateSettingsTab(tabButton) {
        if (!tabButton) return;
        document.querySelectorAll('.settings-tab').forEach((tab) => {
            const isActive = tab === tabButton;
            tab.classList.toggle('active', isActive);
            tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
            tab.tabIndex = isActive ? 0 : -1;
        });
        document.querySelectorAll('.tab-content').forEach((panel) => {
            panel.classList.toggle('active', panel.id === `${tabButton.dataset.tab}-tab`);
        });
    }

    function initSettingsTabs() {
        const tabs = Array.from(document.querySelectorAll('.settings-tab[data-tab]'));
        tabs.forEach((tab, index) => {
            tab.addEventListener('click', () => activateSettingsTab(tab));
            tab.addEventListener('keydown', (e) => {
                let nextIndex = null;
                if (e.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
                else if (e.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
                else if (e.key === 'Home') nextIndex = 0;
                else if (e.key === 'End') nextIndex = tabs.length - 1;
                if (nextIndex === null) return;
                e.preventDefault();
                activateSettingsTab(tabs[nextIndex]);
                tabs[nextIndex].focus();
            });
        });
    }

    // ---- Wiring ----------------------------------------------------------

    document.addEventListener('DOMContentLoaded', () => {
        initSettingsTabs();

        // Individual form submits also trigger a full save (forms have no
        // per-form save buttons on this page - #saveAllBtn is the primary action).
        getForms().forEach((form) => {
            form.addEventListener('submit', (e) => {
                e.preventDefault();
                saveAllSettings();
            });
        });

        document.getElementById('saveAllBtn')?.addEventListener('click', handleSaveButtonClick);

        loadSettings();
    });

    // Database tab actions (buttons are disabled server-side until endpoints exist)
    window.backupDatabase = function () { warnDbActionsUnavailable(); };
    window.restoreDatabase = function () { warnDbActionsUnavailable(); };
    window.clearCache = function () { warnDbActionsUnavailable(); };
    window.optimizeDatabase = function () { warnDbActionsUnavailable(); };
})();
