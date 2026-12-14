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
            amountInput.addEventListener('input', updatePaymentSummary);
        }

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

        const amount = parseFloat(amountInput.value) || 0;
        const processingFee = 0; // No processing fee for now
        const total = amount + processingFee;

        summaryAmount.textContent = `₹ ${amount.toFixed(2)}`;
        summaryTotal.textContent = `₹ ${total.toFixed(2)}`;
    }

    let paymentInFlight = false;

    async function handleSubmit(e) {
        e.preventDefault();

        if (paymentInFlight) return;

        const form = e.target;
        const submitBtn = document.getElementById('submitPayment');
        const btnText = submitBtn.querySelector('.btn-text');
        const btnLoading = submitBtn.querySelector('.btn-loading');

        // Get form data
        const formData = {
            amount: parseFloat(document.getElementById('amount').value),
            semester: document.getElementById('semester').value,
            category: document.getElementById('category').value,
            paymentMethod: document.getElementById('paymentMethod').value,
            description: document.getElementById('description').value
        };

        // Validation
        if (!formData.amount || formData.amount <= 0) {
            notify('Please enter a valid amount', 'error');
            return;
        }

        if (!formData.semester || !formData.category || !formData.paymentMethod) {
            notify('Please fill in all required fields', 'error');
            return;
        }

        // Show loading state
        submitBtn.disabled = true;
        btnText.style.display = 'none';
        btnLoading.style.display = 'inline-flex';

        // Lock the form only after validation passes so a validation failure
        // doesn't leave paymentInFlight stuck true (which would silently
        // block every later submit).
        paymentInFlight = true;

        try {
            // Create payment
            const response = await APP.API.post('/payments', formData);

            if (response.success) {
                // There is no payment gateway: a student's payment is stored as 'pending'
                // until the college office reconciles it. Saying it was "processed"
                // told students their fees were paid when they were not.
                const confirmed = response.data && response.data.status === 'completed';
                notify(confirmed ? 'Payment processed successfully!' : 'Payment recorded. It is pending confirmation by the college office.', 'success');

                // Show payment details in a modal-like manner
                showPaymentSuccess(response.data);

                // Reset form
                form.reset();
                updatePaymentSummary();

                // Redirect to payment history after a delay
                setTimeout(() => {
                    APP.navigateToDashboard('/dashboard/student-payment-history.html');
                }, 3000);
            } else {
                throw new Error(response.error || 'Payment failed');
            }
        } catch (error) {
            console.error('Payment error:', error);
            notify(error.message || 'Failed to process payment. Please try again.', 'error');
        } finally {
            // Hide loading state
            paymentInFlight = false;
            submitBtn.disabled = false;
            btnText.style.display = 'inline';
            btnLoading.style.display = 'none';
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
            <div style="
                background: var(--bg-primary);
                border: 1px solid #333;
                border-radius: 2px;
                padding: 3rem;
                max-width: 500px;
                text-align: center;
                animation: slideUp 0.3s ease;
            ">
                <div style="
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
                <h2 style="color: var(--text-primary); margin-bottom: 1rem;">${confirmed ? 'Payment Successful!' : 'Payment Recorded'}</h2>
                <p style="color: var(--text-secondary); margin-bottom: 2rem;">${confirmed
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

        // Remove overlay on click
        overlay.addEventListener('click', () => {
            overlay.remove();
            style.remove();
        });
    }

})();
