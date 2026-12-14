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

    function esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function notify(message, type) {
        if (window.Toast?.show) window.Toast.show({ type, message });
        else console.log(`[${type}] ${message}`);
    }

    // Strict amount parsing mirrors the server: the route validator uses
    // isFloat and the controller uses Number(), so "100abc" is rejected
    // there. parseFloat("100abc") would silently become 100 here, so the
    // raw text must be a plain decimal (optional exponent) before Number().
    function parseAmountStrict(raw) {
        const text = String(raw ?? '').trim();
        if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) return NaN;
        return Number(text);
    }

    const MAX_AMOUNT = 10000000; // server controller cap: 1,00,00,000

    function setFieldError(fieldId, message) {
        const input = document.getElementById(fieldId);
        const errorEl = document.getElementById(`${fieldId}-error`);
        if (errorEl) {
            errorEl.textContent = message;
            errorEl.hidden = false;
        }
        if (input) input.setAttribute('aria-invalid', 'true');
    }

    function clearFieldError(fieldId) {
        const input = document.getElementById(fieldId);
        const errorEl = document.getElementById(`${fieldId}-error`);
        if (errorEl) {
            errorEl.textContent = '';
            errorEl.hidden = true;
        }
        if (input) input.removeAttribute('aria-invalid');
    }

    function clearAllFieldErrors() {
        ['amount', 'semester', 'category', 'paymentMethod', 'description'].forEach(clearFieldError);
    }

    // APP.API throws Error{status,data} for non-2xx. Route-validator 400s
    // carry data.errors[] with no data.error, so error.message alone would
    // only say "Request failed"; surface the per-field messages instead.
    // A 409 duplicate keeps the server's intent but spells out the next step.
    function errorMessageFor(error) {
        const status = error?.status;
        const data = error?.data;
        if (status === 409 || data?.code === 'DUPLICATE_PAYMENT') {
            return 'An identical payment was just recorded. Check your payment history before submitting it again. If this was intentional, wait a minute and try again.';
        }
        if (status === 400 && Array.isArray(data?.errors) && data.errors.length) {
            const fieldMap = {
                amount: 'amount',
                semester: 'semester',
                category: 'category',
                paymentMethod: 'paymentMethod',
                description: 'description'
            };
            let firstField = null;
            data.errors.forEach((item) => {
                const field = fieldMap[item?.path] || fieldMap[item?.param];
                if (field) {
                    setFieldError(field, String(item?.msg || 'Invalid value.'));
                    if (!firstField) firstField = field;
                }
            });
            if (firstField) document.getElementById(firstField)?.focus();
            const messages = [...new Set(data.errors.map((item) => String(item?.msg || '')).filter(Boolean))];
            return messages.length ? messages.join(' ') : 'Please check the highlighted fields and try again.';
        }
        return data?.error || error?.message || 'Failed to process payment. Please try again.';
    }

    document.addEventListener('DOMContentLoaded', init);

    function init() {
        setupFormListeners();
        updatePaymentSummary();
    }

    function setupFormListeners() {
        const form = document.getElementById('paymentForm');
        const amountInput = document.getElementById('amount');

        // Update summary when amount changes
        if (amountInput) {
            amountInput.addEventListener('input', () => {
                clearFieldError('amount');
                updatePaymentSummary();
            });
        }

        // Clear a field's error as soon as the student corrects it.
        ['semester', 'category', 'paymentMethod'].forEach((fieldId) => {
            document.getElementById(fieldId)?.addEventListener('change', () => clearFieldError(fieldId));
        });
        document.getElementById('description')?.addEventListener('input', () => clearFieldError('description'));

        // Handle form submission
        if (form) {
            form.addEventListener('submit', handleSubmit);
        }
    }

    function updatePaymentSummary() {
        const amountInput = document.getElementById('amount');
        const summaryAmount = document.getElementById('summaryAmount');
        const summaryTotal = document.getElementById('summaryTotal');

        if (!amountInput || !summaryAmount || !summaryTotal) return;

        const parsed = parseAmountStrict(amountInput.value);
        const amount = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
        const processingFee = 0; // No processing fee for now
        const total = amount + processingFee;

        summaryAmount.textContent = `₹ ${amount.toFixed(2)}`;
        summaryTotal.textContent = `₹ ${total.toFixed(2)}`;
    }

    let paymentInFlight = false;
    let paymentRedirectTimer = null;

    async function handleSubmit(e) {
        e.preventDefault();

        if (paymentInFlight) return;

        const form = e.target;
        const submitBtn = document.getElementById('submitPayment');
        const cancelBtn = document.getElementById('cancelPayment');
        const btnText = submitBtn.querySelector('.btn-text');
        const btnLoading = submitBtn.querySelector('.btn-loading');

        clearAllFieldErrors();

        // Get form data. Semester stays the select's string value
        // ("Semester 5"): the server stores that string verbatim.
        const rawAmount = document.getElementById('amount').value;
        const amount = parseAmountStrict(rawAmount);
        const formData = {
            amount,
            semester: document.getElementById('semester').value,
            category: document.getElementById('category').value,
            paymentMethod: document.getElementById('paymentMethod').value,
            description: document.getElementById('description').value
        };

        // Validation, per field, before any request. The minimum matches
        // the input's existing min="1"; the maximum/finite rules match the
        // server controller (positive, <= 1,00,00,000).
        let firstInvalidField = null;
        let firstInvalidMessage = '';
        const recordInvalid = (fieldId, message) => {
            setFieldError(fieldId, message);
            if (!firstInvalidField) {
                firstInvalidField = fieldId;
                firstInvalidMessage = message;
            }
        };

        if (String(rawAmount ?? '').trim() === '') {
            recordInvalid('amount', 'Enter the payment amount.');
        } else if (!Number.isFinite(amount)) {
            recordInvalid('amount', 'Enter a valid amount using numbers only.');
        } else if (amount < 1) {
            recordInvalid('amount', 'Enter an amount of at least ₹1.');
        } else if (amount > MAX_AMOUNT) {
            recordInvalid('amount', 'Amount cannot exceed ₹1,00,00,000.');
        }
        if (!formData.semester) recordInvalid('semester', 'Select a semester.');
        if (!formData.category) recordInvalid('category', 'Select a payment category.');
        if (!formData.paymentMethod) recordInvalid('paymentMethod', 'Select a payment method.');
        if (formData.description && formData.description.length > 500) {
            recordInvalid('description', 'Description must be 500 characters or fewer.');
        }

        if (firstInvalidField) {
            notify(firstInvalidMessage, 'error');
            document.getElementById(firstInvalidField)?.focus();
            return;
        }

        // Show loading state
        submitBtn.disabled = true;
        submitBtn.setAttribute('aria-busy', 'true');
        if (cancelBtn) cancelBtn.disabled = true;
        btnText.style.display = 'none';
        btnLoading.style.display = 'inline-flex';

        // Lock the form only after validation passes so a validation failure
        // doesn't leave paymentInFlight stuck true (which would silently
        // block every later submit). There is no await between the guard at
        // the top and this assignment, so double-clicks/Enter repeats
        // cannot both start a request.
        paymentInFlight = true;
        let paymentSucceeded = false;

        try {
            // Create payment
            const response = await APP.API.post('/payments', formData);

            if (response.success) {
                paymentSucceeded = true;
                // There is no payment gateway: a student's payment is stored as 'pending'
                // until the college office reconciles it. Saying it was "processed"
                // told students their fees were paid when they were not.
                const confirmed = response.data && response.data.status === 'completed';
                notify(confirmed ? 'Payment processed successfully!' : 'Payment recorded. It is pending confirmation by the college office.', 'success');

                // Show payment details in a modal-like manner
                showPaymentSuccess(response.data);

                // Reset form
                form.reset();
                clearAllFieldErrors();
                updatePaymentSummary();

                // Redirect to payment history after a delay
                paymentRedirectTimer = setTimeout(() => {
                    paymentRedirectTimer = null;
                    APP.navigateToDashboard('/dashboard/student-payment-history.html');
                }, 3000);
            } else {
                const error = new Error(response.error || 'Payment failed');
                error.data = response;
                throw error;
            }
        } catch (error) {
            console.error('Payment error:', error);
            notify(errorMessageFor(error), 'error');
        } finally {
            if (paymentSucceeded) {
                // Stay locked until the receipt dialog's action or the
                // auto-redirect leaves this page; otherwise the student
                // could re-submit the just-recorded payment in the gap.
                // The server's 409 duplicate guard is the backstop.
                submitBtn.disabled = true;
                submitBtn.setAttribute('aria-busy', 'true');
                if (cancelBtn) cancelBtn.disabled = true;
            } else {
                // Hide loading state
                paymentInFlight = false;
                submitBtn.disabled = false;
                submitBtn.setAttribute('aria-busy', 'false');
                if (cancelBtn) cancelBtn.disabled = false;
                btnText.style.display = 'inline';
                btnLoading.style.display = 'none';
            }
        }
    }

    function showPaymentSuccess(paymentData) {
        const confirmed = paymentData && paymentData.status === 'completed';
        // Create a success overlay
        const overlay = document.createElement('div');
        overlay.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            bottom: 0;
            background: rgba(0, 0, 0, 0.8);
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 10000;
            animation: fadeIn 0.3s ease;
        `;

        overlay.innerHTML = `
            <div role="dialog" aria-modal="true" aria-labelledby="paymentSuccessTitle" aria-describedby="paymentSuccessDesc" style="
                background: var(--bg-primary);
                border: 1px solid #333;
                border-radius: 2px;
                padding: 3rem;
                max-width: 500px;
                text-align: center;
                animation: slideUp 0.3s ease;
            ">
                <div aria-hidden="true" style="
                    width: 80px;
                    height: 80px;
                    background: rgba(34, 197, 94, 0.1);
                    border-radius: 2px;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    font-size: 3rem;
                    margin: 0 auto 1.5rem;
                ">✓</div>
                <h2 id="paymentSuccessTitle" tabindex="-1" style="color: var(--text-primary); margin-bottom: 1rem;">${confirmed ? 'Payment Successful!' : 'Payment Recorded'}</h2>
                <p id="paymentSuccessDesc" style="color: var(--text-secondary); margin-bottom: 2rem;">${confirmed
        ? 'Your payment has been processed successfully.'
        : 'Your payment has been recorded and is pending confirmation by the college office. It is not marked as paid until then.'}</p>
                <div style="
                    background: var(--bg-secondary);
                    padding: 1.5rem;
                    border-radius: 2px;
                    text-align: left;
                    margin-bottom: 2rem;
                ">
                    <div style="margin-bottom: 1rem;">
                        <small style="color: var(--text-secondary); display: block; margin-bottom: 0.25rem;">Payment ID</small>
                        <strong style="color: var(--text-primary);">${esc(paymentData?.paymentId)}</strong>
                    </div>
                    <div style="margin-bottom: 1rem;">
                        <small style="color: var(--text-secondary); display: block; margin-bottom: 0.25rem;">Transaction ID</small>
                        <strong style="color: var(--text-primary);">${esc(paymentData?.transactionId)}</strong>
                    </div>
                    <div>
                        <small style="color: var(--text-secondary); display: block; margin-bottom: 0.25rem;">Amount</small>
                        <strong style="color:var(--color-accent-text); font-size: 1.5rem;">₹ ${Number(paymentData?.amount || 0).toFixed(2)}</strong>
                    </div>
                </div>
                <p style="color: var(--text-secondary); font-size: 0.875rem;">
                    Redirecting to payment history...
                </p>
                <button type="button" id="paymentSuccessHistoryBtn" style="
                    font-family: var(--font-body);
                    margin-top: 1rem;
                    padding: 0.7rem 1.4rem;
                    min-height: 44px;
                    background: var(--r-accent);
                    color: var(--color-accent-ink);
                    border: 1px solid var(--r-accent);
                    border-radius: var(--r-radius);
                    cursor: pointer;
                    font-size: 0.9rem;
                ">View payment history</button>
            </div>
        `;

        document.body.appendChild(overlay);

        // Add animations
        const style = document.createElement('style');
        style.textContent = `
            @keyframes fadeIn {
                from { opacity: 0; }
                to { opacity: 1; }
            }
            @keyframes slideUp {
                from { transform: translateY(20px); opacity: 0; }
                to { transform: translateY(0); opacity: 1; }
            }
        `;
        document.head.appendChild(style);

        // The receipt stays until the student leaves for payment history
        // (button, backdrop, Escape, or the 3s auto-redirect). Clicking the
        // receipt text to select/copy the IDs must not dismiss it, which the
        // previous any-click handler did. Escape/backdrop go to the same
        // destination as the auto-redirect instead of stranding the locked,
        // reset form underneath.
        const goToHistory = () => {
            if (paymentRedirectTimer) {
                clearTimeout(paymentRedirectTimer);
                paymentRedirectTimer = null;
            }
            APP.navigateToDashboard('/dashboard/student-payment-history.html');
        };
        overlay.querySelector('#paymentSuccessHistoryBtn')?.addEventListener('click', goToHistory);
        overlay.addEventListener('click', (event) => {
            if (event.target === overlay) goToHistory();
        });
        overlay.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') goToHistory();
            // Single-action dialog: keep Tab from slipping behind the modal
            // to the (locked) form underneath.
            if (event.key === 'Tab') {
                event.preventDefault();
                overlay.querySelector('#paymentSuccessHistoryBtn')?.focus();
            }
        });
        overlay.querySelector('#paymentSuccessTitle')?.focus();
    }

})();
