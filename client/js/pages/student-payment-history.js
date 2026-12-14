// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('student')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires student role');
  }
})();

(function () {
    'use strict';

    // Auth check
    if (typeof APP === 'undefined' || !APP.isAuthenticated() || APP.getUserRole() !== 'student') {
        try { window.location.href = '/login.html'; } catch (_) { }
        return;
    }

    const user = APP.Storage.get('user') || {};
    let allPayments = [];

    function esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function notify(message, type) {
        if (window.Toast?.show) window.Toast.show({ type, message });
        else console.log(`[${type}] ${message}`);
    }

    const inrFormatter = new Intl.NumberFormat('en-IN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    });

    // Amounts can arrive as numeric strings (legacy records). Only numbers
    // and numeric strings are amounts: booleans/objects/null/'' are not, and
    // must not collapse to a fake ₹0.00. Commas/₹ in a string are stripped
    // so "1,00,000" parses instead of becoming NaN.
    function parseAmount(value) {
        if (typeof value !== 'number' && typeof value !== 'string') return NaN;
        if (typeof value === 'string' && value.trim() === '') return NaN;
        const normalized = typeof value === 'string' ? value.replace(/[₹,\s]/g, '') : value;
        return Number(normalized);
    }

    function formatAmount(value) {
        const amount = parseAmount(value);
        return Number.isFinite(amount) ? inrFormatter.format(amount) : '—';
    }

    document.addEventListener('DOMContentLoaded', init);

    async function init() {
        setupEventListeners();
        await Promise.all([loadPaymentStats(), loadPaymentHistory()]);
    }

    function setupEventListeners() {
        const applyFiltersBtn = document.getElementById('applyFilters');
        const clearFiltersBtn = document.getElementById('clearFilters');

        if (applyFiltersBtn) {
            applyFiltersBtn.addEventListener('click', applyFilters);
        }

        if (clearFiltersBtn) {
            clearFiltersBtn.addEventListener('click', clearFilters);
        }
    }

    async function loadPaymentStats() {
        try {
            const response = await APP.API.get('/payments/stats');
            
            if (response.success) {
                const stats = response.data;
                // A success payload with missing/non-numeric fields is not a
                // genuine zero: fail into the catch below (which shows '—')
                // instead of rendering ₹0.00 / "undefined" counts.
                const totalPaid = stats ? parseAmount(stats.totalPaid) : NaN;
                const totalPayments = stats ? Number(stats.totalPayments) : NaN;
                const pendingPayments = stats ? Number(stats.pendingPayments) : NaN;
                if (!Number.isFinite(totalPaid) || !Number.isFinite(totalPayments) || !Number.isFinite(pendingPayments)) {
                    throw new Error('Malformed payment stats response');
                }
                setText('totalPaid', `₹ ${formatAmount(totalPaid)}`);
                setText('totalPayments', String(totalPayments));
                setText('pendingPayments', String(pendingPayments));
            } else {
                throw new Error(response.error || 'Failed to load payment stats');
            }
        } catch (error) {
            console.error('Failed to load payment stats:', error);
            notify('Failed to load payment stats', 'error');
            setText('totalPaid', '—');
            setText('totalPayments', '—');
            setText('pendingPayments', '—');
        }
    }

    // The server paginates GET /payments (default limit 20, max 100) and
    // returns { total, page, limit, totalPages }. Fetch every page so the
    // list, counts and client-side filters cover all payments — not just
    // the first page. Any failed page fails the whole load (error state)
    // rather than silently showing a truncated list as complete.
    async function fetchAllPayments() {
        const pageSize = 100;
        const payments = [];
        const seen = new Set();
        let page = 1;
        let totalPages = 1;

        while (page <= totalPages) {
            const response = await APP.API.get(`/payments?page=${page}&limit=${pageSize}`);
            if (!response.success) {
                throw new Error(response.error || 'Failed to load payments');
            }
            if (response.data == null) {
                // No rows on this page; pagination metadata below still applies.
            } else if (!Array.isArray(response.data)) {
                throw new Error('Malformed payment history response');
            } else {
                response.data.forEach((payment) => {
                    const key = payment && (payment.id || payment.paymentId)
                        ? String(payment.id || payment.paymentId)
                        : null;
                    // Pages are fetched back-to-back; de-dupe by payment key
                    // in case a concurrent insert shifts a row across pages.
                    if (key) {
                        if (seen.has(key)) return;
                        seen.add(key);
                    }
                    payments.push(payment);
                });
            }
            const pagination = response.pagination || {};
            const declaredTotalPages = Number(pagination.totalPages);
            const derivedTotalPages = Number.isFinite(Number(pagination.total))
                ? Math.ceil(Number(pagination.total) / pageSize)
                : NaN;
            totalPages = Number.isFinite(declaredTotalPages) && declaredTotalPages > 0
                ? Math.floor(declaredTotalPages)
                : (Number.isFinite(derivedTotalPages) && derivedTotalPages > 0 ? derivedTotalPages : page);
            page += 1;
        }

        return payments;
    }

    async function loadPaymentHistory() {
        const loadingState = document.getElementById('loadingState');
        const emptyState = document.getElementById('emptyState');
        const table = document.getElementById('paymentsTable');

        try {
            // Show loading
            if (loadingState) loadingState.style.display = 'block';
            if (emptyState) emptyState.style.display = 'none';
            if (table) table.style.display = 'none';

            // !success (HTTP 200) and thrown HTTP errors both land in catch.
            allPayments = await fetchAllPayments();

            if (allPayments.length === 0) {
                // Show empty state
                if (loadingState) loadingState.style.display = 'none';
                if (emptyState) {
                    const label = emptyState.querySelector('.empty-state-label');
                    if (label) label.textContent = 'No Payments Recorded';
                    const hint = emptyState.querySelector('.empty-state-hint');
                    if (hint) hint.textContent = 'You haven’t made any payments yet.';
                    const cta = emptyState.querySelector('a.btn');
                    if (cta) cta.style.display = '';
                    emptyState.style.display = 'block';
                }
            } else {
                // Show table with data, honouring any filter chosen while
                // loading was in flight (applyFilters renders allPayments
                // when no filter is set).
                applyFilters();
                if (loadingState) loadingState.style.display = 'none';
                if (table) table.style.display = 'table';
            }
        } catch (error) {
            console.error('Failed to load payment history:', error);
            notify('Failed to load payment history', 'error');

            // Show an error state on failure — not the genuine "no payments" empty state.
            if (loadingState) loadingState.style.display = 'none';
            if (emptyState) {
                const label = emptyState.querySelector('.empty-state-label');
                if (label) label.textContent = 'Payments could not be loaded';
                const hint = emptyState.querySelector('.empty-state-hint');
                if (hint) hint.textContent = 'Please try again later.';
                const cta = emptyState.querySelector('a.btn');
                if (cta) cta.style.display = 'none';
                emptyState.style.display = 'block';
            }
        }
    }

    function renderPaymentsTable(payments) {
        const tbody = document.getElementById('paymentsTableBody');
        if (!tbody) return;

        tbody.innerHTML = '';

        payments.forEach(payment => {
            const row = document.createElement('tr');
            const pay = payment || {};

            // Format date; an unparseable date renders '—', not "Invalid Date".
            const date = new Date(pay.paymentDate);
            const hasValidDate = !Number.isNaN(date.getTime());
            const dateStr = hasValidDate ? date.toLocaleDateString('en-IN', {
                day: '2-digit',
                month: 'short',
                year: 'numeric'
            }) : '—';
            const timeStr = hasValidDate ? date.toLocaleTimeString('en-IN', {
                hour: '2-digit',
                minute: '2-digit'
            }) : '';

            // Status badge class: whitelist known statuses only, so a status
            // value can never inject extra classes into the class attribute.
            const knownStatuses = ['completed', 'pending', 'failed', 'refunded'];
            const statusClass = knownStatuses.includes(pay.status) ? `status-${pay.status}` : '';

            // Doc id is the lookup key for details/receipt; paymentId is the
            // same value on records created server-side and is the fallback
            // if a record arrives without `id`. Without either, the buttons
            // are disabled instead of dead.
            const paymentKey = pay.id || pay.paymentId ? String(pay.id || pay.paymentId) : '';
            const paymentLabel = esc(pay.paymentId || paymentKey);
            const actionsHtml = paymentKey
                ? `<div class="action-buttons">
                        <button type="button" class="btn-small btn-view" data-payment-id="${esc(paymentKey)}" aria-label="View payment ${paymentLabel}">
                            View
                        </button>
                        <button type="button" class="btn-small btn-download" data-payment-id="${esc(paymentKey)}" aria-label="Download receipt for payment ${paymentLabel}">
                            Receipt
                        </button>
                    </div>`
                : `<div class="action-buttons">
                        <button type="button" class="btn-small btn-view" disabled aria-label="View payment unavailable">
                            View
                        </button>
                        <button type="button" class="btn-small btn-download" disabled aria-label="Download receipt unavailable">
                            Receipt
                        </button>
                    </div>`;

            row.innerHTML = `
                <td data-label="Payment ID"><strong>${esc(pay.paymentId)}</strong></td>
                <td data-label="Date">
                    <span class="payment-datetime">
                        <span>${esc(dateStr)}</span>
                        <small style="color: var(--text-secondary);">${esc(timeStr)}</small>
                    </span>
                </td>
                <td data-label="Category">${esc(pay.category)}</td>
                <td data-label="Semester">${esc(pay.semester)}</td>
                <td data-label="Amount"><strong>₹ ${formatAmount(pay.amount)}</strong></td>
                <td data-label="Status"><span class="status-badge${statusClass ? ` ${statusClass}` : ''}">${esc(pay.status)}</span></td>
                <td data-label="Actions">${actionsHtml}</td>
            `;

            tbody.appendChild(row);
        });
    }

    function applyFilters() {
        const statusFilter = document.getElementById('filterStatus').value;
        const categoryFilter = document.getElementById('filterCategory').value;

        let filtered = allPayments;

        if (statusFilter) {
            filtered = filtered.filter(p => p && p.status === statusFilter);
        }

        if (categoryFilter) {
            filtered = filtered.filter(p => p && p.category === categoryFilter);
        }

        renderPaymentsTable(filtered);

        // Show message if no results
        if (filtered.length === 0) {
            const tbody = document.getElementById('paymentsTableBody');
            if (tbody) {
                tbody.innerHTML = `
                    <tr>
                        <td colspan="7" style="text-align: center; padding: 3rem;">
                            <div style="color: var(--text-secondary);">
                                <div style="font-size: 2rem; margin-bottom: 1rem;"></div>
                                <p>No payments found matching your filters.</p>
                                <button class="btn btn-secondary" onclick="document.getElementById('clearFilters').click()" style="margin-top: 1rem;">
                                    Clear Filters
                                </button>
                            </div>
                        </td>
                    </tr>
                `;
            }
        }
    }

    function clearFilters() {
        document.getElementById('filterStatus').value = '';
        document.getElementById('filterCategory').value = '';
        renderPaymentsTable(allPayments);
    }

    function setText(id, text) {
        const el = document.getElementById(id);
        if (el) el.textContent = text;
    }

    function viewPayment(paymentId) {
        if (!paymentId) {
            notify('Payment details unavailable', 'error');
            return;
        }
        // Deep-link shape: the details page reads the `id` query param
        // (LinkEncoding preserves it in production) and uses it as the
        // GET /payments/:paymentId lookup key.
        APP.navigateToDashboard(`/dashboard/student-payment-details.html?id=${encodeURIComponent(paymentId)}`);
    }

    async function downloadReceipt(paymentId) {
        if (!paymentId) {
            notify('Receipt unavailable', 'error');
            return;
        }
        try {
            notify('Downloading receipt...', 'info');

            const accessToken = APP.Storage.get('accessToken');
            // APP.API_URL is '/api' in production but the split-dev API
            // origin on localhost; a bare '/api/...' fetch would hit the
            // static dev server there instead of the API.
            const apiBase = String(APP.API_URL || '/api').replace(/\/+$/, '');
            const url = `${apiBase}/payments/${encodeURIComponent(paymentId)}/receipt`;

            const response = await fetch(url, {
                headers: accessToken ? { 'Authorization': `Bearer ${accessToken}` } : {}
            });

            if (!response.ok) {
                throw new Error('Failed to download receipt');
            }

            const blob = await response.blob();
            const downloadUrl = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = downloadUrl;
            const safeId = String(paymentId).replace(/[^a-zA-Z0-9_-]/g, '') || 'payment';
            a.download = `receipt-${safeId}.pdf`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            // Revoke after the click has had time to start the download.
            setTimeout(() => window.URL.revokeObjectURL(downloadUrl), 1000);

            notify('Receipt downloaded successfully', 'success');
        } catch (error) {
            console.error('Download receipt error:', error);
            notify('Failed to download receipt', 'error');
        }
    }

    // Use event delegation for button clicks instead of inline handlers
    document.addEventListener('click', function(e) {
        const target = e.target;
        if (!target || typeof target.closest !== 'function') return;

        const viewBtn = target.closest('.btn-view');
        if (viewBtn) {
            const paymentId = viewBtn.getAttribute('data-payment-id');
            if (paymentId) viewPayment(paymentId);
        }

        const downloadBtn = target.closest('.btn-download');
        if (downloadBtn) {
            const paymentId = downloadBtn.getAttribute('data-payment-id');
            if (paymentId) downloadReceipt(paymentId);
        }
    });

})();
