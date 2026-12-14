// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('teacher')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires teacher role');
  }
})();

(function () {
    'use strict';

    const RUBRIC_ARCHIVE_KEY = 'rubricArchive';

    let criteria = [];
    let rubrics = [];
    let rubricFilter = 'all';
    let rubricsLoaded = false;
    let savingRubric = false;
    let lastFocusedEl = null;

    const els = {};

    function esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // Escape for a single-quoted JS string inside a double-quoted onclick
    // attribute: backslash/quote/newline for JS, & " < > for the attribute.
    function jsId(id) { return String(id ?? '').replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n'); }

    function authHeaders() {
        const t = window.APP?.Storage?.get?.('accessToken');
        return t ? { Authorization: `Bearer ${t}` } : {};
    }

    function notify(message, type) {
        if (window.Toast?.show) window.Toast.show({ type, message });
        else console.log(`[${type}] ${message}`);
    }

    function cacheEls() {
        els.form = document.getElementById('createRubricForm');
        els.title = document.getElementById('rubricTitle');
        els.assessmentType = document.getElementById('assessmentType');
        els.totalPoints = document.getElementById('totalPoints');
        els.description = document.getElementById('description');
        els.criteriaContainer = document.getElementById('criteriaContainer');
        els.rubricsList = document.getElementById('rubricsList');
        els.rubricSearch = document.getElementById('rubricSearch');
        els.typeFilter = document.getElementById('typeFilter');
        els.modal = document.getElementById('rubricModal');
        els.modalBody = document.getElementById('rubricModalBody');
        els.saveBtn = document.getElementById('saveRubricBtn');
        els.statTotal = document.getElementById('totalRubrics');
        els.statActive = document.getElementById('activeRubrics');
        els.statAvgCriteria = document.getElementById('avgCriteria');
        els.statTemplates = document.getElementById('templatesUsed');
    }

    function bindEvents() {
        els.rubricSearch?.addEventListener('input', () => renderRubricsList());
        els.typeFilter?.addEventListener('change', () => renderRubricsList());

        document.querySelectorAll('.filter-tabs .tab-btn[data-filter]').forEach(btn => {
            btn.addEventListener('click', () => {
                document.querySelectorAll('.filter-tabs .tab-btn').forEach(b => {
                    b.classList.remove('active');
                    b.setAttribute('aria-pressed', 'false');
                });
                btn.classList.add('active');
                btn.setAttribute('aria-pressed', 'true');
                rubricFilter = btn.dataset.filter || 'all';
                renderRubricsList();
            });
        });

        els.modal?.addEventListener('click', (e) => {
            if (e.target === els.modal) closeRubricModal();
        });
    }

    window.loadTemplate = function (kind) {
        const templates = {
            basic: {
                type: 'assignment', points: 100,
                levels: [['Excellent', 100], ['Good', 75], ['Satisfactory', 50], ['Needs Improvement', 25]],
                criteria: [
                    ['Content Accuracy', 'Correctness and depth of content', 40],
                    ['Organization', 'Logical structure and flow', 30],
                    ['Clarity', 'Clear expression of ideas', 30]
                ]
            },
            detailed: {
                type: 'project', points: 150,
                levels: [['Outstanding', 100], ['Proficient', 80], ['Developing', 60], ['Beginning', 40], ['Incomplete', 20]],
                criteria: [
                    ['Research', 'Quality of sources and investigation', 30],
                    ['Analysis', 'Depth of critical analysis', 35],
                    ['Execution', 'Implementation quality', 35],
                    ['Documentation', 'Report and citations', 25],
                    ['Presentation', 'Delivery and visuals', 25]
                ]
            },
            presentation: {
                type: 'presentation', points: 50,
                levels: [['Excellent', 100], ['Good', 75], ['Fair', 50], ['Poor', 25]],
                criteria: [
                    ['Content', 'Relevant and well-prepared material', 15],
                    ['Delivery', 'Speaking skills and engagement', 20],
                    ['Visual Aids', 'Slide quality and support', 15]
                ]
            },
            project: {
                type: 'project', points: 200,
                levels: [['Exceptional', 100], ['Strong', 80], ['Adequate', 60], ['Weak', 40], ['Unacceptable', 0]],
                criteria: [
                    ['Requirements Coverage', 'All specified requirements met', 60],
                    ['Code Quality', 'Structure, readability, tests', 50],
                    ['Functionality', 'Features work as intended', 50],
                    ['Demo & Defense', 'Live demonstration answers', 40]
                ]
            }
        };
        const tpl = templates[kind];
        if (!tpl) return;

        if (els.title && !els.title.value) els.title.value = `${kind.charAt(0).toUpperCase() + kind.slice(1)} Rubric`;
        if (els.assessmentType) els.assessmentType.value = tpl.type;
        if (els.totalPoints) els.totalPoints.value = tpl.points;

        const container = document.querySelector('.levels-row');
        const levelGroups = Array.from(document.querySelectorAll('.level-input-group'));
        // Remove stale extra rows when switching from a larger template (e.g. 5 levels -> 4)
        for (let i = tpl.levels.length; i < levelGroups.length; i += 1) {
            levelGroups[i].remove();
        }
        tpl.levels.forEach(([name, weight], i) => {
            if (i < levelGroups.length) {
                levelGroups[i].querySelector('.level-name-input').value = name;
                levelGroups[i].querySelector('.level-weight-input').value = weight;
            } else if (container) {
                addLevelRow(name, weight);
            }
        });

        criteria = tpl.criteria.map(([name, desc, pts]) => ({ name, description: desc, max_points: pts }));
        renderCriteria();
        notify(`Loaded "${kind}" template`, 'success');
    };

    window.addCriterion = function () {
        criteria.push({ name: '', description: '', max_points: 10 });
        renderCriteria();
    };

    window.removeCriterion = function (idx) {
        const n = Number(idx);
        if (!Number.isInteger(n) || n < 0 || n >= criteria.length) return;
        criteria.splice(n, 1);
        renderCriteria();
    };

    function renderCriteria() {
        if (!els.criteriaContainer) return;

        if (!criteria.length) {
            els.criteriaContainer.innerHTML = '<div class="loading-text">Click "Add Criterion" to start building your rubric</div>';
            if (els.totalPoints) els.totalPoints.value = '';
            return;
        }

        els.criteriaContainer.innerHTML = criteria.map((c, i) => `
            <div class="card" data-idx="${i}" style="margin-bottom:0.75rem;">
                <div style="display:flex; gap:0.75rem; align-items:center; flex-wrap:wrap;">
                    <input type="text" class="form-input criterion-name" data-idx="${i}" placeholder="Criterion name (e.g., Content Quality)" value="${esc(c.name)}" style="flex:2 1 160px;" aria-label="Criterion ${i + 1} name">
                    <input type="number" class="form-input criterion-points" data-idx="${i}" min="1" value="${Number(c.max_points)}" title="Max points" style="flex:0 1 110px;" aria-label="Criterion ${i + 1} max points">
                    <button type="button" class="btn btn-sm btn-danger" onclick="removeCriterion(${i})" aria-label="Remove criterion ${i + 1}">Remove</button>
                </div>
                <input type="text" class="form-input criterion-desc" data-idx="${i}" placeholder="Description / expectations" value="${esc(c.description)}" style="margin-top:0.5rem;" aria-label="Criterion ${i + 1} description">
            </div>
        `).join('');
        syncTotalPoints();

        els.criteriaContainer.querySelectorAll('.criterion-name').forEach(input =>
            input.addEventListener('input', () => { criteria[Number(input.dataset.idx)].name = input.value; }));
        els.criteriaContainer.querySelectorAll('.criterion-desc').forEach(input =>
            input.addEventListener('input', () => { criteria[Number(input.dataset.idx)].description = input.value; }));
        els.criteriaContainer.querySelectorAll('.criterion-points').forEach(input =>
            input.addEventListener('input', () => {
                criteria[Number(input.dataset.idx)].max_points = Number(input.value || 0);
                syncTotalPoints();
            }));
    }

    function addLevelRow(name = '', weight = '') {
        const container = document.querySelector('.levels-row');
        if (!container) return;
        const div = document.createElement('div');
        div.className = 'level-input-group';
        const levelNo = document.querySelectorAll('.level-input-group').length + 1;
        div.innerHTML = `
            <input type="text" class="level-name-input" placeholder="Level name" value="${esc(name)}" aria-label="Level ${levelNo} name">
            <input type="number" class="level-weight-input" placeholder="%" value="${esc(weight)}" min="0" max="100" aria-label="Level ${levelNo} weight percent">
            <button type="button" class="btn btn-sm btn-secondary remove-level-btn" aria-label="Remove level ${levelNo}" title="Remove level">&times;</button>
        `;
        div.querySelector('.remove-level-btn')?.addEventListener('click', () => div.remove());
        container.appendChild(div);
    }

    window.addLevel = function () {
        addLevelRow();
    };

    function collectLevels() {
        const levels = [];
        document.querySelectorAll('.level-input-group').forEach(group => {
            const name = group.querySelector('.level-name-input')?.value?.trim();
            const weight = Number(group.querySelector('.level-weight-input')?.value || 0);
            if (name) levels.push({ name, weight_percent: weight });
        });
        return levels;
    }

    function syncTotalPoints() {
        if (!els.totalPoints) return;
        const sum = criteria.reduce((acc, c) => acc + Number(c.max_points || 0), 0);
        if (sum > 0) els.totalPoints.value = sum;
    }

    const DEFAULT_LEVELS = [['Excellent', 100], ['Good', 75], ['Satisfactory', 50], ['Needs Improvement', 25]];

    function resetLevels() {
        const container = document.querySelector('.levels-row');
        if (!container) return;
        container.innerHTML = DEFAULT_LEVELS.map(([name, weight], i) => `
            <div class="level-input-group">
                <input type="text" class="level-name-input" placeholder="Level ${i + 1} (e.g., ${esc(name)})" value="${esc(name)}" aria-label="Level ${i + 1} name">
                <input type="number" class="level-weight-input" placeholder="%" value="${weight}" min="0" max="100" aria-label="Level ${i + 1} weight percent">
            </div>
        `).join('');
    }

    window.resetRubric = function () {
        criteria = [];
        renderCriteria();
        els.form?.reset();
        // Levels live outside #createRubricForm, so form.reset() never restores
        // or removes them; rebuild the default rows explicitly.
        resetLevels();
        notify('Rubric builder reset', 'info');
    };

    async function loadRubrics() {
        try {
            const resp = await fetch('/api/teacher/rubrics', { headers: authHeaders() });
            if (!resp.ok) throw new Error(`Request failed (${resp.status})`);
            const payload = await resp.json();
            rubrics = payload?.rubrics || [];
            rubricsLoaded = true;
            renderRubricsList();
        } catch (err) {
            console.error('Failed to load rubrics:', err);
            if (els.rubricsList) els.rubricsList.innerHTML = '<div class="loading-text">Failed to load saved rubrics</div>';
        }
    }

    function getArchiveSet() {
        try { return new Set(JSON.parse(localStorage.getItem(RUBRIC_ARCHIVE_KEY) || '[]')); }
        catch (_) { return new Set(); }
    }

    function setArchived(id, archived) {
        const set = getArchiveSet();
        if (archived) set.add(String(id)); else set.delete(String(id));
        try { localStorage.setItem(RUBRIC_ARCHIVE_KEY, JSON.stringify([...set])); } catch (_) { }
        renderRubricsList();
    }

    window.previewSavedRubric = function (id) {
        const r = rubrics.find(item => String(item.id) === String(id));
        if (!r) return;
        showPreview({
            name: r.name,
            assessmentType: '',
            totalPoints: r.total_points,
            description: r.description,
            criteria: (r.criteria || []).map(c => ({
                name: c.name,
                description: c.description,
                max_points: Array.isArray(c.levels) && c.levels.length
                    ? Math.max(...c.levels.map(l => Number(l.points || 0)))
                    : Number(c.max_points || 0)
            }))
        }, true);
    };

    window.toggleArchiveRubric = function (id, archived) {
        setArchived(id, archived);
    };

    function updateStats() {
        if (!rubricsLoaded) return;
        const archiveSet = getArchiveSet();
        const active = rubrics.filter(r => !archiveSet.has(String(r.id))).length;
        const avgCriteria = rubrics.length
            ? Math.round((rubrics.reduce((sum, r) => sum + (Array.isArray(r.criteria) ? r.criteria.length : 0), 0) / rubrics.length) * 10) / 10
            : 0;
        if (els.statTotal) els.statTotal.textContent = String(rubrics.length);
        if (els.statActive) els.statActive.textContent = String(active);
        if (els.statAvgCriteria) els.statAvgCriteria.textContent = String(avgCriteria);
        if (els.statTemplates) els.statTemplates.textContent = '4';
    }

    function renderRubricsList() {
        if (!els.rubricsList) return;
        updateStats();

        const search = (els.rubricSearch?.value || '').toLowerCase();
        const type = els.typeFilter?.value || '';
        const archiveSet = getArchiveSet();

        let items = rubrics.filter(r => {
            // Assessment type is packed into description as
            // "Assessment type: <type>" (see saveRubric); match that token
            // exactly instead of a substring anywhere in name/description
            // (which made e.g. "exam" match "Example").
            if (type) {
                const rubricType = (String(r.description || '').match(/Assessment type:\s*([a-z]+)/i) || [])[1]?.toLowerCase() || '';
                if (rubricType !== String(type).toLowerCase()) return false;
            }
            if (search && !`${r.name} ${r.description}`.toLowerCase().includes(search)) return false;
            return true;
        });

        if (rubricFilter === 'active') items = items.filter(r => !archiveSet.has(String(r.id)));
        else if (rubricFilter === 'archived') items = items.filter(r => archiveSet.has(String(r.id)));

        if (!items.length) {
            els.rubricsList.innerHTML = '<div class="loading-text">No rubrics found. Build one above and click Save Rubric.</div>';
            return;
        }

        els.rubricsList.innerHTML = items.map(r => {
            const archived = archiveSet.has(String(r.id));
            const count = Array.isArray(r.criteria) ? r.criteria.length : 0;
            return `
                <div class="card hover-lift" style="margin-bottom:0.75rem;">
                    <div class="card-header"><strong>${esc(r.name)}</strong> ${archived ? '<span class="badge">Archived</span>' : ''}</div>
                    <div class="card-body">${count} criteria • ${Number(r.total_points || 0)} points${r.description ? ` — ${esc(truncate(r.description, 90))}` : ''}</div>
                    <div class="card-footer">
                        <button class="btn btn-sm" onclick="previewSavedRubric('${jsId(r.id)}')">Preview</button>
                        <button class="btn btn-sm" onclick="toggleArchiveRubric('${jsId(r.id)}', ${archived ? 'false' : 'true'})">${archived ? 'Restore' : 'Archive'}</button>
                    </div>
                </div>
            `;
        }).join('');
    }

    function truncate(text, max) {
        const t = String(text || '');
        return t.length > max ? `${t.slice(0, max)}…` : t;
    }

    window.saveRubric = async function () {
        const name = els.title?.value?.trim();
        const description = els.description?.value?.trim() || '';
        const levels = collectLevels();

        if (!name) { notify('Rubric title is required', 'error'); els.title?.focus(); return; }
        // Server parity (teacher.routes POST /rubrics): name 1-120 chars, max 50 criteria.
        if (name.length > 120) { notify('Rubric title must be 120 characters or fewer', 'error'); els.title?.focus(); return; }
        // The Save button lives outside <form>, so the select's `required`
        // attribute never fires; enforce it here (the type is packed into the
        // saved description and drives the type filter).
        if (!els.assessmentType?.value) { notify('Assessment type is required', 'error'); els.assessmentType?.focus(); return; }
        if (!criteria.length) { notify('Add at least one criterion before saving', 'error'); return; }
        if (criteria.length > 50) { notify('A rubric can have at most 50 criteria', 'error'); return; }
        if (criteria.some(c => !c.name?.trim())) { notify('Every criterion needs a name', 'error'); return; }
        if (criteria.some(c => !Number.isFinite(Number(c.max_points)) || Number(c.max_points) <= 0)) { notify('Every criterion needs positive max points', 'error'); return; }
        // Total Points is not sent to the server (it derives total_points from
        // the level points), so a hand-edited mismatch would silently save a
        // different total than shown. Reject it instead.
        const criteriaSum = criteria.reduce((sum, c) => sum + Number(c.max_points || 0), 0);
        const declaredTotal = els.totalPoints?.value?.trim();
        if (declaredTotal !== '' && declaredTotal !== undefined && Number(declaredTotal) !== criteriaSum) {
            notify(`Total Points (${declaredTotal}) must equal the sum of criterion points (${criteriaSum})`, 'error');
            els.totalPoints?.focus();
            return;
        }
        // collectLevels() drops unnamed rows and defaults a blank weight to 0;
        // a half-filled row would silently change the saved levels. Reject it.
        const partialLevel = Array.from(document.querySelectorAll('.level-input-group')).some(group => {
            const hasName = !!group.querySelector('.level-name-input')?.value?.trim();
            const hasWeight = group.querySelector('.level-weight-input')?.value?.trim() !== '';
            return hasName !== hasWeight;
        });
        if (partialLevel) { notify('Every performance level needs both a name and a weight', 'error'); return; }
        if (!levels.length) { notify('Add at least one performance level before saving', 'error'); return; }
        if (levels.some(l => !Number.isFinite(l.weight_percent) || l.weight_percent < 0 || l.weight_percent > 100)) { notify('Level weights must be between 0 and 100%', 'error'); return; }

        const payload = {
            name,
            description: [description, els.assessmentType?.value ? `Assessment type: ${els.assessmentType.value}` : '']
                .filter(Boolean).join(' • '),
            criteria: criteria.map(c => ({
                name: c.name.trim(),
                description: c.description || '',
                max_points: Number(c.max_points || 0),
                levels: levels.map(l => ({ points: Math.round((l.weight_percent / 100) * Number(c.max_points || 0)), description: l.name }))
            }))
        };

        if (savingRubric) return;
        savingRubric = true;
        if (els.saveBtn) els.saveBtn.disabled = true;
        try {
            const resp = await fetch('/api/teacher/rubrics', {
                method: 'POST',
                headers: { ...authHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await resp.json().catch(() => null);
            if (!resp.ok) throw new Error(data?.error || data?.message || `Request failed (${resp.status})`);
            notify('Rubric saved successfully!', 'success');
            resetRubric();
            await loadRubrics();
        } catch (err) {
            console.error('Save rubric failed:', err);
            notify(err.message || 'Failed to save rubric', 'error');
        } finally {
            savingRubric = false;
            if (els.saveBtn) els.saveBtn.disabled = false;
        }
    };

    window.previewRubric = function () {
        const levels = collectLevels();
        showPreview({
            name: els.title?.value?.trim() || 'Untitled Rubric',
            assessmentType: els.assessmentType?.value || '',
            totalPoints: criteria.reduce((sum, c) => sum + Number(c.max_points || 0), 0),
            description: els.description?.value?.trim(),
            criteria,
            levels
        });
    };

    function showPreview(draft, hideLevels) {
        if (!els.modalBody) return;
        const levels = draft.levels && draft.levels.length
            ? `<p><strong>Levels:</strong> ${draft.levels.map(l => esc(`${l.name} (${l.weight_percent}%)`)).join(' • ')}</p>`
            : '';

        els.modalBody.innerHTML = `
            <h3>${esc(draft.name)}</h3>
            ${draft.assessmentType ? `<p><strong>Type:</strong> ${esc(draft.assessmentType)}</p>` : ''}
            ${draft.description ? `<p>${esc(draft.description)}</p>` : ''}
            <table style="width:100%; border-collapse:collapse; margin-top:1rem;">
                <thead>
                    <tr>
                        <th scope="col" style="text-align:left; padding:0.5rem; border-bottom:1px dotted var(--r-line-strong);">Criterion</th>
                        <th scope="col" style="text-align:left; padding:0.5rem; border-bottom:1px dotted var(--r-line-strong);">Description</th>
                        <th scope="col" style="text-align:right; padding:0.5rem; border-bottom:1px dotted var(--r-line-strong);">Points</th>
                    </tr>
                </thead>
                <tbody>
                    ${(draft.criteria || []).length ? (draft.criteria || []).map(c => `
                        <tr>
                            <td style="padding:0.5rem; border-bottom:1px solid var(--glass-border);"><strong>${esc(c.name || '-')}</strong></td>
                            <td style="padding:0.5rem; border-bottom:1px solid var(--glass-border);">${esc(c.description || '-')}</td>
                            <td style="padding:0.5rem; border-bottom:1px solid var(--glass-border); text-align:right;">${Number(c.max_points || 0)}</td>
                        </tr>
                    `).join('') : '<tr><td colspan="3" style="padding:1rem; text-align:center;">No criteria added yet</td></tr>'}
                </tbody>
            </table>
            <p style="margin-top:0.75rem;"><strong>Total Points:</strong> ${Number(draft.totalPoints || 0)}</p>
            ${hideLevels ? '' : levels}
        `;
        if (els.modal) els.modal.style.display = 'flex';
        lastFocusedEl = document.activeElement;
        els.modal?.querySelector('.modal-close')?.focus();
    }

    window.closeRubricModal = function () {
        if (els.modal) els.modal.style.display = 'none';
        if (lastFocusedEl && lastFocusedEl.isConnected) lastFocusedEl.focus();
        lastFocusedEl = null;
    };

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && els.modal && els.modal.style.display === 'flex') {
            window.closeRubricModal();
        }
    });
    // Backdrop-click is already bound in bindEvents() after cacheEls();
    // els.modal is empty at this point, so binding it here would be dead.

    window.exportRubric = function () {
        const data = {
            name: els.title?.value?.trim() || 'Rubric',
            assessmentType: els.assessmentType?.value || '',
            totalPoints: criteria.reduce((sum, c) => sum + Number(c.max_points || 0), 0),
            description: els.description?.value?.trim() || '',
            levels: collectLevels(),
            criteria
        };
        if (!data.criteria.length) { notify('Nothing to export yet — build the rubric first', 'warning'); return; }
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `${(data.name || 'rubric').replace(/[^\w-]+/g, '_')}.json`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(link.href);
        notify('Rubric exported as JSON', 'success');
    };

    document.addEventListener('DOMContentLoaded', () => {
        cacheEls();
        bindEvents();
        renderCriteria();
        loadRubrics();
    });
})();
