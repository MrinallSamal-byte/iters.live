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
    let currentPayment = null;
    let currentPaymentId = null;
    const KNOWN_STATUSES = ['completed', 'pending', 'failed', 'refunded'];

    function esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function notify(message, type) {
        if (window.Toast?.show) window.Toast.show({ type, message });
        else console.log(`[${type}] ${message}`);
    }

    // Merged query params for this page. In production the visible route is
    // `/r/<base64(path?query)>`, so `window.location.search` is empty and the
    // query only survives inside the encoded token. Decode it via
    // LinkEncoding.getEncodedRedirectUrl (same pattern as chatbot.js) and
    // merge it over the plain `location.search` fallback (direct/localhost
    // loads, or if LinkEncoding is unavailable/throws). Decoded values win
    // when present; empty decoded values never clobber the fallback.
    function getMergedUrlParams() {
        const params = new URLSearchParams(window.location.search || '');
        try {
            if (window.LinkEncoding && typeof window.LinkEncoding.getEncodedRedirectUrl === 'function') {
                const decodedUrl = window.LinkEncoding.getEncodedRedirectUrl(window.location.pathname) || '';
                const queryIndex = decodedUrl.indexOf('?');
                if (queryIndex !== -1) {
                    const decodedParams = new URLSearchParams(decodedUrl.slice(queryIndex + 1).split('#')[0]);
                    decodedParams.forEach((value, key) => {
                        if (value) params.set(key, value);
                    });
                }
            }
        } catch (_) {
            // Decoding is best-effort only: fall back to location.search.
        }
        return params;
    }

    document.addEventListener('DOMContentLoaded', init);

    async function init() {
        // Listeners first so the error-state Retry button works on a failed load.
        setupEventListeners();

        // Get payment ID from URL (decoded /r/ query merged with location.search)
        const urlParams = getMergedUrlParams();
        currentPaymentId = urlParams.get('id');

        if (!currentPaymentId) {
            showError('Payment ID not provided', 'missing-id');
            return;
        }

        await loadPaymentDetails(currentPaymentId);
    }

    function setupEventListeners() {
        const downloadBtn = document.getElementById('downloadReceipt');
        const printBtn = document.getElementById('printReceipt');
        const retryBtn = document.getElementById('retryPaymentLoad');

        if (downloadBtn) {
            downloadBtn.addEventListener('click', downloadReceipt);
        }

        if (printBtn) {
            printBtn.addEventListener('click', printReceipt);
        }

        if (retryBtn) {
            retryBtn.addEventListener('click', () => {
                if (currentPaymentId) loadPaymentDetails(currentPaymentId);
            });
        }
    }

    async function loadPaymentDetails(paymentId) {
        const loadingState = document.getElementById('loadingState');
        const errorState = document.getElementById('errorState');
        const content = document.getElementById('paymentContent');

        try {
            // Show loading
            if (loadingState) loadingState.style.display = 'block';
            if (errorState) errorState.style.display = 'none';
            if (content) content.style.display = 'none';

            const response = await APP.API.get(`/payments/${encodeURIComponent(paymentId)}`);

            if (response.success) {
                currentPayment = response.data;
                renderPaymentDetails(currentPayment);

                // Show content
                if (loadingState) loadingState.style.display = 'none';
                if (content) content.style.display = 'block';
            } else {
                throw new Error(response.error || 'Payment not found');
            }
        } catch (error) {
            console.error('Failed to load payment details:', error);
            // APP.API attaches the HTTP status to thrown errors: 404 is a
            // genuinely missing payment, 403 is someone else's payment, and
            // anything else (5xx, network) is a transient load failure that
            // is worth a Retry. The server never returns 200 + success:false
            // for this route, so a status-less error lands in load-error.
            const status = error && error.status;
            if (status === 404) {
                showError(error.message || 'Payment not found', 'not-found');
            } else if (status === 403) {
                showError('You do not have access to this payment.', 'forbidden');
            } else if (status === 401) {
                showError('Your session has expired. Please sign in again.', 'load-error', false);
            } else {
                showError(error.message || 'Failed to load payment details', 'load-error');
            }
        }
    }

    function normalizedStatus(payment) {
        return String((payment && payment.status) || '').trim().toLowerCase();
    }

    function formatPaymentDateTime(value) {
        const date = new Date(value);
        if (!value || Number.isNaN(date.getTime())) return '--';
        return date.toLocaleDateString('en-IN', {
            day: '2-digit',
            month: 'long',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
    }

    function renderPaymentDetails(payment) {
        // Update status header based on payment status
        const statusIcon = document.getElementById('statusIcon');
        const statusTitle = document.getElementById('statusTitle');
        const statusSubtitle = document.getElementById('statusSubtitle');
        const status = normalizedStatus(payment);
        const isKnown = KNOWN_STATUSES.includes(status);

        // The tint comes from a themed CSS class, not an inline background:
        // inline rgba() would bypass the light/dark token values.
        if (statusIcon) {
            statusIcon.className = `status-icon${isKnown ? ` status-icon-${status}` : ''}`;
        }
        if (status === 'completed') {
            if (statusIcon) statusIcon.textContent = '✓';
            if (statusTitle) statusTitle.textContent = 'Payment Successful';
            if (statusSubtitle) statusSubtitle.textContent = 'Your payment has been processed successfully';
        } else if (status === 'pending') {
            if (statusIcon) statusIcon.textContent = '…';
            if (statusTitle) statusTitle.textContent = 'Payment Pending';
            if (statusSubtitle) statusSubtitle.textContent = 'Your payment is being processed';
        } else if (status === 'failed') {
            if (statusIcon) statusIcon.textContent = '✗';
            if (statusTitle) statusTitle.textContent = 'Payment Failed';
            if (statusSubtitle) statusSubtitle.textContent = 'There was an issue processing your payment';
        } else if (status === 'refunded') {
            if (statusIcon) statusIcon.textContent = '';
            if (statusTitle) statusTitle.textContent = 'Payment Refunded';
            if (statusSubtitle) statusSubtitle.textContent = 'This payment has been refunded';
        } else {
            // Unknown/missing status must not keep the static
            // "Payment Successful" placeholder from the HTML.
            if (statusIcon) statusIcon.textContent = '!';
            if (statusTitle) statusTitle.textContent = 'Payment Details';
            if (statusSubtitle) statusSubtitle.textContent = 'Here is the information for this payment';
        }

        // Payment Information
        setText('paymentId', payment.paymentId);
        setText('transactionId', payment.transactionId);

        setText('paymentDate', formatPaymentDateTime(payment.paymentDate));

        // Status with badge. The class is only ever a known status, so a
        // stored status with spaces/markup cannot inject arbitrary classes;
        // the (textContent-set) label shows the normalized value.
        const statusEl = document.getElementById('paymentStatus');
        if (statusEl) {
            statusEl.textContent = status || '--';
            statusEl.className = `status-badge${isKnown ? ` status-${status}` : ''}`;
        }

        // Student Information
        setText('studentName', payment.studentName || user.name || '--');
        setText('studentRegNo', payment.studentRegNo || user.registration_number || '--');
        setText('studentEmail', payment.studentEmail || user.email || '--');

        // Payment Details
        setText('semester', payment.semester);
        setText('category', payment.category);
        setText('paymentMethod', payment.paymentMethod);
        setText('description', payment.description || 'N/A');
        // A pending/failed/refunded figure is not money paid (the server
        // PDF labels it "Amount" too); only completed payments say Paid.
        setText('amountLabel', status === 'completed' ? 'Amount Paid' : 'Amount');
        setText('amount', `₹ ${(Number(payment.amount) || 0).toFixed(2)}`);
        // The actions download/print exactly what the server PDF contains,
        // so their labels follow the same completed-vs-acknowledgement split.
        const dlBtn = document.getElementById('downloadReceipt');
        if (dlBtn) dlBtn.textContent = status === 'completed' ? 'Download Receipt' : 'Download Acknowledgement';
        const prBtn = document.getElementById('printReceipt');
        if (prBtn) prBtn.textContent = status === 'completed' ? 'Print Receipt' : 'Print Acknowledgement';
    }

    // kind: 'not-found' | 'forbidden' | 'missing-id' | 'load-error'.
    // Retry only helps a transient load failure; a missing/forbidden
    // payment will still be missing/forbidden on a second attempt.
    function showError(message, kind, showRetry) {
        const loadingState = document.getElementById('loadingState');
        const errorState = document.getElementById('errorState');
        const errorMessage = document.getElementById('errorMessage');
        const errorTitle = document.getElementById('errorTitle');
        const retryBtn = document.getElementById('retryPaymentLoad');

        const titles = {
            'not-found': 'Payment Not Found',
            'forbidden': 'Access Denied',
            'missing-id': 'No Payment Selected',
            'load-error': 'Couldn’t Load Payment Details'
        };
        if (errorTitle) errorTitle.textContent = titles[kind] || titles['load-error'];
        if (loadingState) loadingState.style.display = 'none';
        if (errorState) errorState.style.display = 'block';
        if (errorMessage) errorMessage.textContent = message;
        if (retryBtn) {
            const retry = showRetry !== undefined ? showRetry : kind === 'load-error';
            retryBtn.style.display = retry ? '' : 'none';
        }
    }

    function setText(id, text) {
        const el = document.getElementById(id);
        // textContent = undefined renders the literal string "undefined";
        // missing API/user fields should show the placeholder instead.
        if (el) el.textContent = (text === undefined || text === null || text === '') ? '--' : text;
    }

    async function downloadReceipt() {
        if (!currentPayment) return;

        // getRecord injects the doc `id` (== paymentId); fall back to the
        // stored paymentId so a record without one cannot 404 as "undefined".
        const receiptId = currentPayment.id || currentPayment.paymentId;
        if (!receiptId) {
            notify('Failed to download receipt', 'error');
            return;
        }

        try {
            notify('Downloading receipt...', 'info');

            // Get the access token (omit the header entirely when absent,
            // mirroring downloadWithAuth in main.js, instead of "Bearer null")
            const accessToken = APP.Storage.get('accessToken');

            const apiBase = String((typeof APP !== 'undefined' && APP.API_URL) || '/api').replace(/\/+$/, '');
            const url = `${apiBase}/payments/${encodeURIComponent(receiptId)}/receipt`;

            const response = await fetch(url, {
                headers: accessToken ? { 'Authorization': `Bearer ${accessToken}` } : {}
            });

            if (!response.ok) {
                // Surface the server's 403/404 instead of one generic failure.
                let message = 'Failed to download receipt';
                try {
                    const data = await response.json();
                    if (response.status === 403) message = 'You do not have access to this receipt';
                    else if (response.status === 404) message = 'Receipt not found';
                    else message = (data && (data.error || data.message)) || message;
                } catch (_) { /* non-JSON error body: keep the generic message */ }
                throw new Error(message);
            }

            // Get the blob
            const blob = await response.blob();

            // Create download link. The filename is sanitised the same way
            // the server sanitises its Content-Disposition filename.
            const safeName = String(currentPayment.paymentId || receiptId).replace(/[^a-zA-Z0-9_-]/g, '') || 'payment';
            const downloadUrl = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = downloadUrl;
            a.download = `receipt-${safeName}.pdf`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            // Revoking synchronously can cancel the download in some
            // browsers; defer it like downloadWithAuth in main.js does.
            setTimeout(() => window.URL.revokeObjectURL(downloadUrl), 1000);

            notify('Receipt downloaded successfully', 'success');
        } catch (error) {
            console.error('Download receipt error:', error);
            notify(error.message || 'Failed to download receipt', 'error');
        }
    }

    function printReceipt() {
        if (!currentPayment) return;

        // Create a printable version
        const printWindow = window.open('', '_blank');
        if (!printWindow) {
            notify('Please allow popups to print receipt', 'error');
            return;
        }

        const date = new Date(currentPayment.paymentDate);
        const hasValidDate = Boolean(currentPayment.paymentDate) && !Number.isNaN(date.getTime());
        const dateStr = hasValidDate ? date.toLocaleDateString('en-IN', {
            day: '2-digit',
            month: 'long',
            year: 'numeric'
        }) : '--';
        const timeStr = hasValidDate ? date.toLocaleTimeString('en-IN', {
            hour: '2-digit',
            minute: '2-digit'
        }) : '--';

        // Mirror the server PDF: only a completed payment is a receipt;
        // anything else is an acknowledgement of what was declared, and
        // its figure is an amount, not money paid.
        const isCompleted = normalizedStatus(currentPayment) === 'completed';
        const receiptHeading = isCompleted ? 'Payment Receipt' : 'Payment Acknowledgement (pending confirmation)';
        const amountLabel = isCompleted ? 'Amount Paid' : 'Amount';

        printWindow.document.write(`
            <!DOCTYPE html>
            <html>
            <head>
                <title>Payment Receipt - ${esc(currentPayment.paymentId)}</title>
                <style>
                    body {
                        font-family: Arial, sans-serif;
                        padding: 40px;
                        max-width: 800px;
                        margin: 0 auto;
                    }
                    .header {
                        text-align: center;
                        margin-bottom: 40px;
                        border-bottom: 2px solid #333;
                        padding-bottom: 20px;
                    }
                    .header h1 {
                        margin: 0;
                        font-size: 28px;
                    }
                    .header h2 {
                        margin: 10px 0 0;
                        font-size: 20px;
                        font-weight: normal;
                    }
                    .section {
                        margin-bottom: 30px;
                    }
                    .section h3 {
                        margin-bottom: 15px;
                        font-size: 16px;
                        text-transform: uppercase;
                        color: #666;
                    }
                    .detail-row {
                        display: flex;
                        padding: 8px 0;
                        border-bottom: 1px solid #eee;
                    }
                    .detail-row label {
                        font-weight: bold;
                        width: 200px;
                    }
                    .detail-row span {
                        flex: 1;
                    }
                    .amount-box {
                        background: #f5f5f5;
                        padding: 20px;
                        text-align: center;
                        margin: 30px 0;
                        border: 2px solid #333;
                    }
                    .amount-box .label {
                        font-size: 14px;
                        color: #666;
                        margin-bottom: 10px;
                    }
                    .amount-box .value {
                        font-size: 32px;
                        font-weight: bold;
                    }
                    .footer {
                        margin-top: 50px;
                        text-align: center;
                        font-size: 12px;
                        color: #666;
                    }
                    @media print {
                        body {
                            padding: 20px;
                        }
                    }
                </style>
            </head>
            <body>
                <div class="header">
                    <h1>ITER COLLEGE</h1>
                    <h2>${esc(receiptHeading)}</h2>
                </div>

                <div class="section">
                    <h3>Receipt Details</h3>
                    <div class="detail-row">
                        <label>Payment ID:</label>
                        <span>${esc(currentPayment.paymentId)}</span>
                    </div>
                    <div class="detail-row">
                        <label>Transaction ID:</label>
                        <span>${esc(currentPayment.transactionId)}</span>
                    </div>
                    <div class="detail-row">
                        <label>Date:</label>
                        <span>${esc(dateStr)}</span>
                    </div>
                    <div class="detail-row">
                        <label>Time:</label>
                        <span>${esc(timeStr)}</span>
                    </div>
                </div>

                <div class="section">
                    <h3>Student Information</h3>
                    <div class="detail-row">
                        <label>Name:</label>
                        <span>${esc(currentPayment.studentName || user.name || '--')}</span>
                    </div>
                    <div class="detail-row">
                        <label>Registration Number:</label>
                        <span>${esc(currentPayment.studentRegNo || user.registration_number || '--')}</span>
                    </div>
                    <div class="detail-row">
                        <label>Email:</label>
                        <span>${esc(currentPayment.studentEmail || user.email || '--')}</span>
                    </div>
                </div>

                <div class="section">
                    <h3>Payment Details</h3>
                    <div class="detail-row">
                        <label>Semester:</label>
                        <span>${esc(currentPayment.semester)}</span>
                    </div>
                    <div class="detail-row">
                        <label>Category:</label>
                        <span>${esc(currentPayment.category)}</span>
                    </div>
                    <div class="detail-row">
                        <label>Payment Method:</label>
                        <span>${esc(currentPayment.paymentMethod)}</span>
                    </div>
                    <div class="detail-row">
                        <label>Description:</label>
                        <span>${esc(currentPayment.description) || 'N/A'}</span>
                    </div>
                    <div class="detail-row">
                        <label>Status:</label>
                        <span style="text-transform: uppercase;">${esc(normalizedStatus(currentPayment) || '--')}</span>
                    </div>
                </div>

                <div class="amount-box">
                    <div class="label">${esc(amountLabel)}</div>
                    <div class="value">₹ ${(Number(currentPayment.amount) || 0).toFixed(2)}</div>
                </div>

                <div class="footer">
                    <p>This is a computer-generated receipt and does not require a signature.</p>
                    <p>Generated on: ${new Date().toLocaleDateString('en-IN')} ${new Date().toLocaleTimeString('en-IN')}</p>
                </div>
            </body>
            </html>
        `);

        printWindow.document.close();
        printWindow.focus();

        // Wait for content to load, then print
        setTimeout(() => {
            printWindow.print();
        }, 250);
    }

})();
