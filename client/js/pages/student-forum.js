// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('student')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires student role');
  }
})();

// ponytail: wired to /api/forum (previously hardcoded prototype data)
/**
 * Student Forum Page
 * Q&A platform for students to ask questions and get answers
 */

(function() {
    'use strict';

    // Live data populated from /api/forum
    const forumData = {
        questions: [],
        contributors: []
    };

    let currentPage = 1;
    const itemsPerPage = 6;
    let filteredQuestions = [];
    let currentCategory = 'all';
    let questionSubmitting = false;
    let answerSubmitting = false;
    let acceptingAnswer = false;
    let detailRequestSeq = 0;
    let lastFocusedElement = null;

    // Server paging for /forum/questions (server caps limit at 50): page 1 is
    // fetched by loadQuestions(); "Load more" appends later pages on demand.
    const SERVER_PAGE_SIZE = 50;
    let loadedServerPage = 0;
    let loadedServerTotalPages = 1;
    let loadingMoreQuestions = false;
    let loadMoreFailed = false;
    let listRequestSeq = 0;

    function esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // JS string literal safe inside a double-quoted HTML attribute. esc alone
    // is not enough for onclick args: the browser decodes &#39; back to a
    // quote before the handler runs, ending the JS string early.
    function jsArg(value) {
        return esc(JSON.stringify(String(value ?? '')));
    }

    // ---- API -> renderer mapping ----
    // Server rows are flat (author_name, tags string, answer_count); renderers
    // expect an author object, tag arrays and camelCase dates, so map instead of rewrite.
    function initialsOf(name) {
        return String(name || '?').trim().split(/\s+/).slice(0, 2).map(n => n.charAt(0).toUpperCase()).join('') || '?';
    }

    function parseTags(raw) {
        return Array.isArray(raw) ? raw : String(raw || '').split(',').map(t => t.trim()).filter(Boolean);
    }

    function mapQuestion(raw) {
        const answerCount = typeof raw.answer_count === 'number'
            ? raw.answer_count
            : (Array.isArray(raw.answers) ? raw.answers.length : 0);
        const tags = parseTags(raw.tags);
        return {
            id: raw.id,
            title: raw.title,
            description: raw.description,
            category: String(raw.category || 'general').toLowerCase(),
            status: raw.status || (answerCount > 0 ? 'answered' : 'open'),
            views: raw.views || 0,
            upvotes: raw.upvotes || 0,
            tags: tags.length > 0 ? tags : [String(raw.category || 'general').toLowerCase()],
            author: {
                name: raw.author_name || 'Unknown User',
                avatar: initialsOf(raw.author_name),
                role: raw.author_role || 'student'
            },
            answers: answerCount,
            createdAt: raw.created_at,
            lastActivity: raw.updated_at || raw.created_at,
            isAuthor: raw.isAuthor === true,
            userHasUpvoted: raw.userHasUpvoted === true
        };
    }

    function mapAnswer(raw) {
        return {
            id: raw.id,
            content: raw.content,
            author: raw.author_name || 'Unknown User',
            role: raw.author_role || 'student',
            avatar: initialsOf(raw.author_name),
            upvotes: raw.upvotes || 0,
            accepted: Boolean(raw.is_accepted),
            createdAt: raw.created_at,
            isAuthor: raw.isAuthor === true,
            userHasUpvoted: raw.userHasUpvoted === true
        };
    }

    function toast(message, type) {
        if (window.APP && typeof window.APP.showToast === 'function') {
            window.APP.showToast(message, type);
        } else if (typeof window.showToast === 'function') {
            window.showToast(message, type);
        }
    }

    function setTextById(id, value) {
        const el = document.getElementById(id);
        if (el) el.textContent = value;
    }

    function rememberFocus(modal) {
        if (modal && !modal.contains(document.activeElement)) {
            lastFocusedElement = document.activeElement;
        }
    }

    function restoreFocus() {
        if (lastFocusedElement && typeof lastFocusedElement.focus === 'function') {
            try { lastFocusedElement.focus({ preventScroll: true }); } catch (e) { lastFocusedElement.focus(); }
        }
        lastFocusedElement = null;
    }

    function applyUpvoteResult(btn, res) {
        if (!btn || !res || typeof res.upvotes !== 'number') return;
        btn.textContent = `Upvote (${res.upvotes})`;
        if (typeof res.userHasUpvoted === 'boolean') {
            btn.setAttribute('aria-pressed', String(res.userHasUpvoted));
        }
    }

    // Server returns pagination:{page,limit,total,totalPages}; if a response
    // ever omits it, fall back to the requested page (= end of list).
    function paginationOf(res, requestedPage) {
        const p = (res && res.pagination) || {};
        const page = Number(p.page);
        const totalPages = Number(p.totalPages);
        return {
            page: Number.isFinite(page) && page >= 1 ? page : requestedPage,
            totalPages: Number.isFinite(totalPages) && totalPages >= 1 ? totalPages : requestedPage
        };
    }

    function updateLoadMoreFooter() {
        const footer = document.getElementById('questionsLoadMore');
        if (!footer) return;
        const btn = document.getElementById('loadMoreQuestionsBtn');
        const status = document.getElementById('loadMoreStatus');
        // Hidden before the first successful load, on initial-load error and
        // for an empty forum - none of those are end-of-list states.
        if (loadedServerPage < 1 || forumData.questions.length === 0) {
            footer.hidden = true;
            if (status) status.textContent = '';
            return;
        }
        footer.hidden = false;
        if (btn) btn.hidden = false;
        if (loadingMoreQuestions) {
            if (btn) { btn.disabled = true; btn.textContent = 'Loading more...'; }
            if (status) status.textContent = '';
        } else if (loadMoreFailed) {
            // Distinct from end-of-list: the same server page is retried.
            if (btn) { btn.disabled = false; btn.textContent = 'Retry loading more'; }
            if (status) status.textContent = 'Could not load more questions. Please try again.';
        } else if (loadedServerTotalPages > loadedServerPage) {
            if (btn) { btn.disabled = false; btn.textContent = 'Load more questions'; }
            if (status) status.textContent = '';
        } else {
            if (btn) btn.hidden = true;
            if (status) status.textContent = 'Showing all questions';
        }
    }

    function getCurrentUserId() {
        try {
            const user = window.APP && window.APP.Storage.get('user');
            return user ? (user.id || user.uid || null) : null;
        } catch (e) {
            return null;
        }
    }

    // Initialize page
    function init() {
        setupEventListeners();
        loadStats();
        loadCategoryCounts();
        loadQuestions();
        loadContributors();
    }

    // Load statistics
    async function loadStats() {
        try {
            const res = await APP.API.get('/forum/stats');
            const stats = res.stats || {};
            setTextById('totalQuestions', stats.total_questions ?? 0);
            setTextById('answeredQuestions', stats.answered_questions ?? 0);
            setTextById('activeUsers', stats.active_users ?? 0);
        } catch (err) {
            console.error('Forum stats error:', err);
            // X5: don't leave placeholders/zeros masquerading as real stats
            ['totalQuestions', 'answeredQuestions', 'activeUsers'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.textContent = '\u2014';
            });
            toast(err.message || 'Failed to load forum stats', 'error');
        }
    }

    // Load category counts
    function loadCategoryCounts() {
        const counts = {
            all: forumData.questions.length,
            academic: forumData.questions.filter(q => q.category === 'academic').length,
            technical: forumData.questions.filter(q => q.category === 'technical').length,
            placement: forumData.questions.filter(q => q.category === 'placement').length,
            campus: forumData.questions.filter(q => q.category === 'campus').length,
            general: forumData.questions.filter(q => q.category === 'general').length
        };

        setTextById('countAll', counts.all);
        setTextById('countAcademic', counts.academic);
        setTextById('countTechnical', counts.technical);
        setTextById('countPlacement', counts.placement);
        setTextById('countCampus', counts.campus);
        setTextById('countGeneral', counts.general);
    }

    // Load questions (first server page; later pages via loadMoreQuestions)
    async function loadQuestions() {
        const container = document.getElementById('questionsList');
        container.innerHTML = '<div class="loading-text">LOADING...</div>';
        document.getElementById('pagination').innerHTML = '';

        // A fresh first-page load supersedes any in-flight Load more append.
        const seq = ++listRequestSeq;
        loadedServerPage = 0;
        loadedServerTotalPages = 1;
        loadingMoreQuestions = false;
        loadMoreFailed = false;
        updateLoadMoreFooter();

        try {
            const res = await APP.API.get(`/forum/questions?page=1&limit=${SERVER_PAGE_SIZE}`);
            if (seq !== listRequestSeq) return;
            forumData.questions = (res.questions || []).map(mapQuestion);
            const paging = paginationOf(res, 1);
            loadedServerPage = paging.page;
            loadedServerTotalPages = paging.totalPages;
        } catch (err) {
            if (seq !== listRequestSeq) return;
            console.error('Load questions error:', err);
            container.innerHTML = `
                <div class="loading-text">
                    <h3>Failed to load questions</h3>
                    <p>Please try refreshing the page.</p>
                </div>
            `;
            // Counts from the pre-load render are placeholders, not real zeros.
            ['countAll', 'countAcademic', 'countTechnical', 'countPlacement', 'countCampus', 'countGeneral']
                .forEach(id => setTextById(id, '\u2014'));
            toast(err.message || 'Failed to load questions', 'error');
            updateLoadMoreFooter();
            return;
        }

        loadCategoryCounts();

        if (forumData.questions.length === 0) {
            container.innerHTML = `
                <div class="loading-text">
                    <div style="font-size: 3rem; margin-bottom: 1rem;"></div>
                    <h3>NO QUESTIONS YET</h3>
                    <p>Be the first to ask!</p>
                </div>
            `;
            document.getElementById('pagination').innerHTML = '';
            updateLoadMoreFooter();
            return;
        }

        filterQuestions();
        updateLoadMoreFooter();
    }

    // Append the next server page, deduped by id (a post created while paging
    // shifts later pages, so a boundary row can repeat). A failure leaves the
    // current list untouched and does not advance the page, so retry refetches it.
    window.loadMoreQuestions = async function() {
        if (loadingMoreQuestions || loadedServerPage < 1) return;
        if (loadedServerTotalPages <= loadedServerPage) return;

        const seq = listRequestSeq;
        const nextPage = loadedServerPage + 1;
        loadingMoreQuestions = true;
        loadMoreFailed = false;
        updateLoadMoreFooter();

        let appended = false;
        try {
            const res = await APP.API.get(`/forum/questions?page=${nextPage}&limit=${SERVER_PAGE_SIZE}`);
            if (seq !== listRequestSeq) return;
            const seen = new Set(forumData.questions.map(q => String(q.id)));
            const fresh = [];
            for (const q of (res.questions || []).map(mapQuestion)) {
                const key = String(q.id);
                if (seen.has(key)) continue;
                seen.add(key);
                fresh.push(q);
            }
            forumData.questions = forumData.questions.concat(fresh);
            const paging = paginationOf(res, nextPage);
            loadedServerPage = paging.page;
            loadedServerTotalPages = paging.totalPages;
            appended = true;
        } catch (err) {
            if (seq !== listRequestSeq) return;
            console.error('Load more questions error:', err);
            loadMoreFailed = true;
            toast(err.message || 'Failed to load more questions', 'error');
        } finally {
            if (seq === listRequestSeq) {
                loadingMoreQuestions = false;
                updateLoadMoreFooter();
            }
        }

        if (!appended || seq !== listRequestSeq) return;
        loadCategoryCounts();
        filterQuestions();
        updateLoadMoreFooter();
    };

    // Render pagination
    function renderPagination() {
        const totalPages = Math.ceil(filteredQuestions.length / itemsPerPage);
        if (totalPages <= 1) {
            document.getElementById('pagination').innerHTML = '';
            return;
        }

        let paginationHTML = `
            <button class="page-btn" ${currentPage === 1 ? 'disabled' : ''} 
                onclick="changePage(${currentPage - 1})">Prev</button>
        `;

        for (let i = 1; i <= totalPages; i++) {
            if (i === 1 || i === totalPages || (i >= currentPage - 1 && i <= currentPage + 1)) {
                paginationHTML += `
                    <button class="page-btn ${i === currentPage ? 'active' : ''}" ${i === currentPage ? 'aria-current="page"' : ''}
                        onclick="changePage(${i})">${i}</button>
                `;
            } else if (i === currentPage - 2 || i === currentPage + 2) {
                paginationHTML += '<span style="padding: 0.5rem;">...</span>';
            }
        }

        paginationHTML += `
            <button class="page-btn" ${currentPage === totalPages ? 'disabled' : ''} 
                onclick="changePage(${currentPage + 1})">Next</button>
        `;

        document.getElementById('pagination').innerHTML = paginationHTML;
    }

    // Change page
    window.changePage = function(page) {
        const totalPages = Math.ceil(filteredQuestions.length / itemsPerPage);
        if (page < 1 || page > totalPages) return;
        currentPage = page;
        loadQuestionsPage();
        document.querySelector('.questions-container').scrollIntoView({ behavior: 'smooth', block: 'start' });
    };

    // Render current page of already-loaded questions
    function loadQuestionsPage() {
        const container = document.getElementById('questionsList');
        const start = (currentPage - 1) * itemsPerPage;
        const end = start + itemsPerPage;
        const questions = filteredQuestions.slice(start, end);

        if (questions.length === 0) {
            container.innerHTML = `
                <div class="loading-text">
                    <div style="font-size: 3rem; margin-bottom: 1rem;"></div>
                    <h3>No questions found</h3>
                    <p>Try adjusting your filters or be the first to ask!</p>
                </div>
            `;
            document.getElementById('pagination').innerHTML = '';
            return;
        }

        container.innerHTML = questions.map(q => `
            <div class="question-card" onclick="openQuestionDetail(${jsArg(q.id)})">
                <div class="question-header">
                    <h3 class="question-title"><button type="button" class="question-title-btn" onclick="openQuestionDetail(${jsArg(q.id)}); event.stopPropagation();">${esc(q.title)}</button></h3>
                    <span class="question-status ${q.status === 'answered' ? 'status-answered' : 'status-open'}">
                        ${q.status === 'answered' ? 'Answered' : 'Open'}
                    </span>
                </div>
                <p class="question-excerpt">${esc(q.description)}</p>
                <div class="question-meta">
                    <div class="question-author">
                        <span class="author-avatar">${esc(q.author.avatar)}</span>
                        <span>${esc(q.author.name)}</span>
                    </div>
                    <div class="question-stats">
                        <span class="stat-item">${esc(q.answers)} answers</span>
                        <span class="stat-item">${esc(q.views)} views</span>
                        <span class="stat-item">${esc(q.upvotes)} upvotes</span>
                    </div>
                    <div class="question-tags">
                        ${q.tags.map(tag => `<span class="question-tag">${esc(tag)}</span>`).join('')}
                    </div>
                </div>
            </div>
        `).join('');

        renderPagination();
    }

    // Load contributors
    async function loadContributors() {
        const container = document.getElementById('contributorsList');
        container.innerHTML = '<div class="loading-text">LOADING...</div>';

        try {
            const res = await APP.API.get('/forum/contributors');
            const badges = ['', '', '', ''];
            forumData.contributors = (res.contributors || []).map((c, i) => ({
                name: c.name || 'Anonymous',
                role: String(c.role || 'member').charAt(0).toUpperCase() + String(c.role || '').slice(1),
                answers: c.answer_count ?? c.answers ?? 0,
                badge: badges[i] || ''
            }));

            const topEl = document.getElementById('topContributors');
            if (topEl) topEl.textContent = forumData.contributors.length;

            container.innerHTML = forumData.contributors.length
                ? forumData.contributors.map(c => `
                <div class="contributor-card">
                    <div class="contributor-avatar">${esc(initialsOf(c.name))}</div>
                    <div class="contributor-info">
                        <div class="contributor-name">${esc(c.name)}</div>
                        <div class="contributor-stats">${esc(c.role)} • ${esc(c.answers)} answers</div>
                    </div>
                    <span class="contributor-badge">${esc(c.badge)}</span>
                </div>
            `).join('')
                : '<div class="loading-text">No contributors yet. Answers you post will appear here.</div>';
        } catch (err) {
            console.error('Load contributors error:', err);
            container.innerHTML = '<div class="loading-text">Failed to load contributors.</div>';
            setTextById('topContributors', '\u2014');
        }
    }

    // Setup event listeners
    function setupEventListeners() {
        // Category buttons
        document.querySelectorAll('.category-btn').forEach(btn => {
            btn.addEventListener('click', function() {
                const category = this.dataset.category;
                currentCategory = category;
                
                document.querySelectorAll('.category-btn').forEach(b => {
                    b.classList.remove('active');
                    b.setAttribute('aria-pressed', 'false');
                });
                this.classList.add('active');
                this.setAttribute('aria-pressed', 'true');
                
                filterQuestions();
            });
        });

        // Search input
        document.getElementById('forumSearch').addEventListener('input', debounce(filterQuestions, 300));

        // Filter selects
        document.getElementById('filterStatus').addEventListener('change', filterQuestions);
        document.getElementById('sortOrder').addEventListener('change', filterQuestions);

        // Filter tags
        document.querySelectorAll('.filter-tag').forEach(tag => {
            tag.addEventListener('click', function() {
                const pressed = this.classList.toggle('active');
                this.setAttribute('aria-pressed', String(pressed));
                filterQuestions();
            });
        });

        // New question form
        document.getElementById('newQuestionForm').addEventListener('submit', handleNewQuestion);
    }

    // Filter questions
    function filterQuestions() {
        const searchTerm = (document.getElementById('forumSearch')?.value || '').toLowerCase();
        const statusFilter = document.getElementById('filterStatus')?.value || '';
        const sortOrder = document.getElementById('sortOrder')?.value || 'newest';
        const activeTags = Array.from(document.querySelectorAll('.filter-tag.active'))
            .map(tag => tag.dataset.tag);

        filteredQuestions = forumData.questions.filter(q => {
            // Category filter
            if (currentCategory !== 'all' && q.category !== currentCategory) return false;

            // Search filter
            if (searchTerm && !String(q.title || '').toLowerCase().includes(searchTerm) &&
                !String(q.description || '').toLowerCase().includes(searchTerm)) return false;

            // Status filter
            if (statusFilter) {
                if (statusFilter === 'unanswered' && (q.answers || 0) > 0) return false;
                if (statusFilter === 'answered' && q.status !== 'answered') return false;
                if (statusFilter === 'open' && q.status !== 'open') return false;
            }

            // Tags filter (server rows may carry capitalised tags; compare case-insensitively)
            if (activeTags.length > 0 && !(Array.isArray(q.tags) && activeTags.some(active =>
                q.tags.some(tag => String(tag).toLowerCase() === String(active).toLowerCase())))) return false;

            return true;
        });

        // Sort
        switch (sortOrder) {
            case 'newest':
                filteredQuestions.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
                break;
            case 'popular':
                filteredQuestions.sort((a, b) => (b.upvotes || 0) - (a.upvotes || 0));
                break;
            case 'unanswered':
                filteredQuestions.sort((a, b) => (a.answers || 0) - (b.answers || 0));
                break;
            case 'recent-activity':
                filteredQuestions.sort((a, b) => new Date(b.lastActivity) - new Date(a.lastActivity));
                break;
        }

        currentPage = 1;
        loadQuestionsPage();
    }

    // Open new question modal
    window.openNewQuestionModal = function() {
        const modal = document.getElementById('newQuestionModal');
        rememberFocus(modal);
        modal.style.display = 'flex';
        document.getElementById('questionTitle')?.focus();
    };

    // Close new question modal
    window.closeNewQuestionModal = function() {
        document.getElementById('newQuestionModal').style.display = 'none';
        document.getElementById('newQuestionForm').reset();
        restoreFocus();
    };

    // Handle new question submission
    async function handleNewQuestion(e) {
        e.preventDefault();
        if (questionSubmitting) return;

        const title = document.getElementById('questionTitle').value.trim();
        const category = document.getElementById('questionCategory').value;
        const description = document.getElementById('questionDescription').value.trim();
        const tags = document.getElementById('questionTags').value.split(',').map(t => t.trim()).filter(Boolean);

        if (!title || !category || !description) {
            toast('Please fill in all required fields', 'error');
            return;
        }
        // Mirror server limits (forum.routes MAX_TITLE / MAX_BODY) before posting.
        if (title.length > 200) {
            toast('Title is limited to 200 characters', 'error');
            return;
        }
        if (description.length > 10000) {
            toast('Description is limited to 10000 characters', 'error');
            return;
        }

        const form = document.getElementById('newQuestionForm');
        const submitBtn = form.querySelector('button[type="submit"]');

        questionSubmitting = true;
        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.dataset.originalText = submitBtn.textContent;
            submitBtn.textContent = 'Posting...';
        }

        try {
            const res = await APP.API.post('/forum/questions', { title, description, category, tags });
            const newQuestion = mapQuestion(res.question || {});
            // Server does not echo author profile fields
            newQuestion.author = { name: 'You', avatar: initialsOf('You'), role: 'student' };
            newQuestion.createdAt = newQuestion.createdAt || new Date().toISOString();
            newQuestion.lastActivity = newQuestion.lastActivity || newQuestion.createdAt;

            if (res && res.question && res.question.id) {
                forumData.questions.unshift(newQuestion);
            } else {
                // No usable row echoed back: refetch rather than showing a phantom card.
                loadQuestions();
            }

            closeNewQuestionModal();
            loadStats();
            loadCategoryCounts();
            if (res && res.question && res.question.id) filterQuestions();

            toast((res && res.message) || 'Question posted successfully!', 'success');
        } catch (err) {
            console.error('Create question error:', err);
            toast(err.message || 'Failed to post question', 'error');
        } finally {
            questionSubmitting = false;
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = submitBtn.dataset.originalText || 'Post Question';
            }
        }
    }

    // Open question detail modal
    window.openQuestionDetail = async function(questionId) {
        const body = document.getElementById('questionDetailBody');
        const modal = document.getElementById('questionDetailModal');
        const seq = ++detailRequestSeq;
        rememberFocus(modal);

        document.getElementById('modalQuestionTitle').textContent = 'Loading...';
        body.innerHTML = '<div class="loading-text">LOADING...</div>';
        modal.style.display = 'flex';

        let question;
        let answers = [];
        try {
            const res = await APP.API.get(`/forum/questions/${encodeURIComponent(questionId)}`);
            if (seq !== detailRequestSeq) return;
            question = mapQuestion((res && res.question) || {});
            answers = (Array.isArray(res && res.question && res.question.answers) ? res.question.answers : []).map(mapAnswer);
        } catch (err) {
            if (seq !== detailRequestSeq) return;
            console.error('Get question error:', err);
            body.innerHTML = '<div class="loading-text">Failed to load question.</div>';
            toast(err.message || 'Failed to load question', 'error');
            return;
        }

        document.getElementById('modalQuestionTitle').textContent = question.title || '';

        const isAuthor = question.isAuthor === true;

        body.innerHTML = `
            <div class="question-detail">
                <div class="question-meta" style="margin-bottom: 1rem;">
                    <div class="question-author">
                        <span class="author-avatar">${esc(question.author.avatar)}</span>
                        <span>${esc(question.author.name)}</span>
                        <span style="color: var(--text-secondary); font-size: 0.85rem;">
                            • ${formatTimeAgo(question.createdAt)}
                        </span>
                    </div>
                </div>
                <p style="color: var(--text-primary); line-height: 1.7; margin-bottom: 1rem;">
                    ${esc(question.description)}
                </p>
                <div class="question-tags" style="margin-bottom: 1rem;">
                    ${question.tags.map(tag => `<span class="question-tag">${esc(tag)}</span>`).join('')}
                </div>
                <div class="question-stats" style="margin-bottom: 1.5rem;">
                    <span class="stat-item"> ${esc(question.views)} views</span>
                    ${isAuthor
                        ? `<span class="stat-item"> ${esc(question.upvotes)} upvotes</span>`
                        : `<button type="button" class="vote-btn" aria-pressed="${question.userHasUpvoted ? 'true' : 'false'}" onclick="upvoteQuestion(${jsArg(question.id)}, this)">Upvote (${esc(question.upvotes)})</button>`}
                </div>
                
                <div class="answer-section">
                    <h4 style="color: var(--text-primary); margin-bottom: 1rem;">
                        ${answers.length} Answers
                    </h4>
                    ${renderAnswers(answers, question, isAuthor)}
                    
                    <div style="margin-top: 1.5rem;">
                        <h4 style="color: var(--text-primary); margin-bottom: 0.75rem;"> Your Answer</h4>
                        <textarea id="answerContent" class="form-textarea" rows="4" aria-label="Your answer" maxlength="10000"
                            placeholder="Share your knowledge or insights..."></textarea>
                        <div style="margin-top: 0.75rem;">
                            <button class="btn btn-primary" id="postAnswerBtn" onclick="submitAnswer(${jsArg(question.id)})">
                                Post Answer
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        `;
        modal.querySelector('.modal-close')?.focus();
    };

    // Render answers for a question
    function renderAnswers(answers, question, isAuthor) {
        if (!answers || answers.length === 0) {
            return '<p style="color: var(--text-secondary); text-align: center; padding: 2rem;">No answers yet. Be the first to answer!</p>';
        }

        return answers.map(a => `
            <div class="answer-card ${a.accepted ? 'accepted' : ''}">
                <div class="answer-header">
                    <div class="answer-author">
                        <span class="author-avatar">${esc(a.avatar)}</span>
                        <span style="font-weight: 600; color: var(--text-primary);">${esc(a.author)}</span>
                        <span style="color: var(--text-secondary); font-size: 0.85rem;">${esc(a.role)}</span>
                        ${a.accepted ? '<span style="color: var(--color-success); font-weight: 600; margin-left: 0.5rem;">Accepted</span>' : ''}
                    </div>
                </div>
                <p class="answer-content">${esc(a.content)}</p>
                <div class="answer-actions">
                    ${a.isAuthor
                        ? `<span class="stat-item">${esc(a.upvotes)} upvotes</span>`
                        : `<button type="button" class="vote-btn" aria-pressed="${a.userHasUpvoted ? 'true' : 'false'}" onclick="upvoteAnswer(${jsArg(a.id)}, this)">Upvote (${esc(a.upvotes)})</button>`}
                    <button type="button" class="vote-btn" onclick="document.getElementById('answerContent')?.focus()">Reply</button>
                    ${isAuthor && !a.accepted ? `<button type="button" class="vote-btn" onclick="acceptAnswer(${jsArg(question.id)}, ${jsArg(a.id)}, this)">Accept Answer</button>` : ''}
                </div>
            </div>
        `).join('');
    }

    // Close question detail modal
    window.closeQuestionDetailModal = function() {
        document.getElementById('questionDetailModal').style.display = 'none';
        restoreFocus();
    };

    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        const newModal = document.getElementById('newQuestionModal');
        const detailModal = document.getElementById('questionDetailModal');
        if (newModal && newModal.style.display === 'flex') window.closeNewQuestionModal();
        if (detailModal && detailModal.style.display === 'flex') window.closeQuestionDetailModal();
    });

    ['newQuestionModal', 'questionDetailModal'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener('click', (event) => {
                if (event.target === el) {
                    if (id === 'newQuestionModal') window.closeNewQuestionModal();
                    else window.closeQuestionDetailModal();
                }
            });
        }
    });

    // Upvote an answer (server toggles; disable while in flight so a double-click cannot toggle twice)
    window.upvoteAnswer = async function(answerId, btn) {
        if (btn && btn.disabled) return;
        if (btn) btn.disabled = true;
        try {
            const res = await APP.API.post(`/forum/answers/${encodeURIComponent(answerId)}/upvote`, {});
            applyUpvoteResult(btn, res);
        } catch (err) {
            console.error('Upvote error:', err);
            toast(err.message || 'Failed to upvote', 'error');
        } finally {
            if (btn) btn.disabled = false;
        }
    };

    // Upvote a question (same toggle contract as answers)
    window.upvoteQuestion = async function(questionId, btn) {
        if (btn && btn.disabled) return;
        if (btn) btn.disabled = true;
        try {
            const res = await APP.API.post(`/forum/questions/${encodeURIComponent(questionId)}/upvote`, {});
            applyUpvoteResult(btn, res);
            const local = forumData.questions.find(q => String(q.id) === String(questionId));
            if (local && res && typeof res.upvotes === 'number') {
                local.upvotes = res.upvotes;
                local.userHasUpvoted = res.userHasUpvoted === true;
                loadQuestionsPage();
            }
        } catch (err) {
            console.error('Question upvote error:', err);
            toast(err.message || 'Failed to upvote', 'error');
        } finally {
            if (btn) btn.disabled = false;
        }
    };

    // Accept an answer (question author only, enforced server-side)
    window.acceptAnswer = async function(questionId, answerId, btn) {
        if (acceptingAnswer) return;
        acceptingAnswer = true;
        if (btn) btn.disabled = true;
        try {
            const res = await APP.API.post(`/forum/answers/${encodeURIComponent(answerId)}/accept`, {});
            toast((res && res.message) || 'Answer accepted', 'success');
            openQuestionDetail(questionId);
        } catch (err) {
            console.error('Accept answer error:', err);
            toast(err.message || 'Failed to accept answer', 'error');
        } finally {
            acceptingAnswer = false;
            if (btn) btn.disabled = false;
        }
    };

    // Submit answer
    window.submitAnswer = async function(questionId) {
        if (answerSubmitting) return;

        const textarea = document.getElementById('answerContent');
        const content = textarea ? textarea.value.trim() : '';

        if (!content) {
            toast('Please write your answer first', 'error');
            return;
        }
        if (content.length > 10000) {
            toast('Answers are limited to 10000 characters', 'error');
            return;
        }

        const submitBtn = document.getElementById('postAnswerBtn');

        answerSubmitting = true;
        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.dataset.originalText = submitBtn.textContent;
            submitBtn.textContent = 'Posting...';
        }

        try {
            const res = await APP.API.post(`/forum/questions/${encodeURIComponent(questionId)}/answers`, { content });

            // Server list rows keep a denormalized answer_count; bump locally until next reload
            const local = forumData.questions.find(q => String(q.id) === String(questionId));
            if (local) {
                local.answers++;
                local.lastActivity = (res && res.answer && res.answer.created_at) || new Date().toISOString();
                filterQuestions();
            }

            toast((res && res.message) || 'Answer submitted successfully!', 'success');
            openQuestionDetail(questionId);
        } catch (err) {
            console.error('Post answer error:', err);
            toast(err.message || 'Failed to post answer', 'error');
        } finally {
            answerSubmitting = false;
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = submitBtn.dataset.originalText || 'Post Answer';
            }
        }
    };

    // Utility functions
    function formatTimeAgo(dateString) {
        const date = new Date(dateString);
        if (!Number.isFinite(date.getTime())) return '';
        const now = new Date();
        const diffMs = now - date;
        if (diffMs < 60000) return 'just now';
        const diffMins = Math.floor(diffMs / 60000);
        const diffHours = Math.floor(diffMs / 3600000);
        const diffDays = Math.floor(diffMs / 86400000);

        if (diffMins < 60) return `${diffMins} minutes ago`;
        if (diffHours < 24) return `${diffHours} hours ago`;
        if (diffDays < 7) return `${diffDays} days ago`;
        return date.toLocaleDateString();
    }

    function debounce(func, wait) {
        let timeout;
        return function executedFunction(...args) {
            const later = () => {
                clearTimeout(timeout);
                func(...args);
            };
            clearTimeout(timeout);
            timeout = setTimeout(later, wait);
        };
    }

    // Initialize when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
