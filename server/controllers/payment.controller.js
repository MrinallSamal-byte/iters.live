/**
 * Payment Controller
 * Handles student payment operations: create, view, history, receipt generation
 */

const crypto = require('crypto');
const { isFirebaseAdminReady } = require('../database/firebase');
const {
    listRecords,
    getRecord,
    runTransaction,
    isValidDocId
} = require('../services/firebase-data.service');
const { compositeDocId } = require('../utils/doc-id.util');
const PDFDocument = require('pdfkit');

const DUPLICATE_WINDOW_MS = 60 * 1000;

function serializePaymentDate(value) {
    if (!value) return new Date();
    if (typeof value.toDate === 'function') return value.toDate();
    return value;
}

function toPaymentDate(value) {
    const serialized = serializePaymentDate(value);
    const date = serialized instanceof Date ? serialized : new Date(serialized);
    return Number.isNaN(date.getTime()) ? new Date() : date;
}

// Serializes the duplicate-check + insert per normalised
// (user, semester, category, amount) so two concurrent submits in this
// process cannot both pass the check before either inserts. This lock is a
// contention reducer and serializes the legacy listRecords check below; the
// cross-instance guarantee is the transactional claim in createPayment.
const inFlightPayments = new Map();
function enqueuePayment(key, task) {
    const previous = inFlightPayments.get(key) || Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => {});
    inFlightPayments.set(key, tail);
    tail.then(() => {
        if (inFlightPayments.get(key) === tail) inFlightPayments.delete(key);
    });
    return run;
}

// Key-only normalisation for the duplicate claim: "Semester 5", "5" and 5 are
// the same semester. The stored `semester` field is left untouched. A digit
// run following the word semester/sem wins over any earlier run, so
// "Batch 2025 Semester 5" keys as 5, not 2025; without such a run (or when it
// is out of range) the previous first-digit-run behaviour applies unchanged.
function claimSemesterKey(value) {
    const text = String(value ?? '').trim().toLowerCase();
    const semesterMatch = text.match(/\b(?:semester|sem)[\s\-:._#]*(\d+)/);
    if (semesterMatch) {
        const n = Number(semesterMatch[1]);
        if (n >= 1 && n <= 8) return String(n);
    }
    const match = text.match(/(\d+)/);
    if (match) {
        const n = Number(match[1]);
        if (n >= 1 && n <= 8) return String(n);
    }
    return text;
}

function claimCategoryKey(value) {
    return String(value).trim().toLowerCase().replace(/\s+/g, ' ');
}

async function loadAuthorizedPayment(paymentId, userId) {
    if (!isValidDocId(paymentId)) {
        return { errorStatus: 404, error: 'Payment not found' };
    }
    const payment = await getRecord('payments', paymentId);
    if (!payment) {
        return { errorStatus: 404, error: 'Payment not found' };
    }
    if (payment.userId !== userId) {
        return { errorStatus: 403, error: 'Unauthorized access to payment' };
    }
    return { payment };
}

/**
 * POST /api/payments
 * Create a new payment record
 */
const createPayment = async (req, res) => {
    try {
        const userId = req.user.id;
        // Only these fields are read from the body: client-supplied userId,
        // status, transactionId, reconciled, role, etc. are never trusted.
        const { amount, semester, category, paymentMethod, description } = req.body || {};

        // Validation
        if (!amount || semester === undefined || semester === null || semester === '' || !category || !paymentMethod) {
            return res.status(400).json({
                success: false,
                error: 'Amount, semester, category, and payment method are required'
            });
        }

        // Everything else stored verbatim must be a bounded string (semester
        // also accepts a finite number, as older clients sent one). Objects or
        // oversized values would be persisted unchecked and break rendering.
        const semesterText = typeof semester === 'string'
            ? semester
            : (typeof semester === 'number' && Number.isFinite(semester) ? String(semester) : null);
        if (!semesterText || !semesterText.trim() || semesterText.length > 32
            || typeof category !== 'string' || !category.trim() || category.length > 100
            || typeof paymentMethod !== 'string' || !paymentMethod.trim() || paymentMethod.length > 50
            || (description !== undefined && description !== null && (typeof description !== 'string' || description.length > 500))) {
            return res.status(400).json({
                success: false,
                error: 'Invalid payment details: semester, category, payment method, and description must be short strings'
            });
        }

        // Validate amount (Number, not parseFloat, so "100abc" is rejected;
        // booleans/objects/arrays are not amounts). The amount is still
        // self-declared: with no gateway it is recorded as pending only.
        const parsedAmount = (typeof amount === 'boolean' || typeof amount === 'object') ? NaN : Number(amount);
        if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
            return res.status(400).json({
                success: false,
                error: 'Invalid amount: amount must be a positive number'
            });
        }
        if (parsedAmount > 1e7) {
            return res.status(400).json({
                success: false,
                error: 'Invalid amount: amount cannot exceed 1,00,00,000'
            });
        }

        if (!isFirebaseAdminReady) {
            return res.status(503).json({
                success: false,
                error: 'Payment persistence requires database configuration'
            });
        }

        // The same payment submitted twice within a minute (double click, retry after a
        // slow response) is almost certainly one intended payment, not two. There is no
        // gateway to de-duplicate it, so refuse the repeat instead of recording it twice.
        // The check + insert run under a per-payment lock: without it, two concurrent
        // submits both pass the check before either inserts and both are recorded.
        const semKey = claimSemesterKey(semesterText);
        const catKey = claimCategoryKey(category);
        const amountPaise = Math.round(parsedAmount * 100);
        const claimId = compositeDocId('payclaim', String(userId), semKey, catKey, amountPaise);
        await enqueuePayment(`${userId}\u0000${semKey}\u0000${catKey}\u0000${amountPaise}`, async () => {
            const sameAsBefore = await listRecords('payments', {
                filters: [
                    { field: 'userId', value: userId },
                    { field: 'category', value: category },
                    { field: 'amount', value: parsedAmount }
                ]
            });
            const cutoff = Date.now() - DUPLICATE_WINDOW_MS;
            let duplicate = sameAsBefore.find((record) => {
                const created = record.createdAt;
                const millis = created && typeof created.toDate === 'function' ? created.toDate().getTime() : Date.parse(created);
                if (!Number.isFinite(millis) || millis < cutoff) return false;
                // Legacy records with no semester stay a conservative match.
                return !record.semester || claimSemesterKey(record.semester) === semKey;
            });
            if (duplicate) {
                // A stored claim is authoritative for the duplicate window
                // (the transaction below re-checks it): bypass the legacy
                // createdAt lookback only when a claim exists and has
                // expired. With no claim (pre-claim legacy record) the
                // lookback stays conservative and still blocks.
                const claim = await getRecord('payment_claims', claimId);
                if (claim && !(Date.parse(claim.expiresAt) > Date.now())) {
                    duplicate = null;
                }
            }
            if (duplicate) {
                return res.status(409).json({
                    success: false,
                    code: 'DUPLICATE_PAYMENT',
                    error: 'An identical payment was just recorded. Check your payment history before submitting it again.'
                });
            }

            // Generate collision-proof payment ID
            const paymentId = `PAY${crypto.randomUUID().replace(/-/g, '')}`;
            const nowIso = new Date().toISOString();

            // Create payment record (status is server-derived, never from the body)
            const payment = {
                paymentId,
                userId,
                studentName: req.user.name,
                studentEmail: req.user.email,
                studentRegNo: req.user.registration_number || req.user.reg_no || req.user.student_id || 'N/A',
                amount: parsedAmount,
                semester: semesterText,
                category,
                paymentMethod,
                description: description || '',
                // ponytail: no gateway verification -> verify via gateway webhook before marking completed
                status: req.user.role === 'admin' ? 'completed' : 'pending',
                transactionId: `TXN${crypto.randomUUID().replace(/-/g, '')}`,
                paymentDate: nowIso,
                createdAt: nowIso,
                // Admin reconciliation fields
                reconciled: false,
                reconciledBy: null,
                reconciledAt: null,
                notes: ''
            };

            // Claim + payment commit atomically: another instance's live claim
            // for this normalised key blocks the duplicate even though this
            // process never saw its insert. An expired claim is overwritten in
            // the same commit, so legitimate repeats after the window pass.
            // Ids/timestamps are fixed before the transaction so a Firestore
            // retry writes identical data; res.* runs only after commit. On
            // transaction failure the outer catch fails closed with the
            // existing 500 — never fall back to a non-transactional insert.
            const claimExpiresAt = new Date(Date.now() + DUPLICATE_WINDOW_MS).toISOString();
            const outcome = await runTransaction(async (tx) => {
                const claim = await tx.get('payment_claims', claimId);
                if (claim && Date.parse(claim.expiresAt) > Date.now()) {
                    return { duplicate: true };
                }
                tx.set('payment_claims', claimId, {
                    userId: String(userId),
                    semester: semesterText,
                    category,
                    amount: parsedAmount,
                    amountPaise,
                    paymentId,
                    createdAt: nowIso,
                    expiresAt: claimExpiresAt
                });
                tx.set('payments', paymentId, payment);
                return { duplicate: false };
            });

            if (outcome.duplicate) {
                return res.status(409).json({
                    success: false,
                    code: 'DUPLICATE_PAYMENT',
                    error: 'An identical payment was just recorded. Check your payment history before submitting it again.'
                });
            }

            res.json({
                success: true,
                message: 'Payment recorded successfully',
                data: {
                    paymentId,
                    transactionId: payment.transactionId,
                    amount: payment.amount,
                    status: payment.status
                }
            });
        });

    } catch (error) {
        console.error('Create payment error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to process payment'
        });
    }
};

/**
 * GET /api/payments
 * Get payment history for current student
 */
const getPaymentHistory = async (req, res) => {
    try {
        const userId = req.user.id;
        const { page = 1, limit, pageSize, status, category } = req.query;
        // `limit` is the documented param; `pageSize` (?page&pageSize) is
        // honoured as an alias when limit is absent.
        const requestedLimit = limit !== undefined ? limit : pageSize;

        const filters = [{ field: 'userId', value: userId }];
        if (status) {
            filters.push({ field: 'status', value: status });
        }
        if (category) {
            filters.push({ field: 'category', value: category });
        }

        const allPayments = await listRecords('payments', {
            filters,
            orderBy: [{ field: 'paymentDate', direction: 'desc' }]
        });
        const total = allPayments.length;

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, Math.min(100, parseInt(requestedLimit, 10) || 20));
        const offset = (pageNum - 1) * limitNum;

        if (offset >= total) {
            return res.json({
                success: true,
                data: [],
                pagination: {
                    total,
                    page: pageNum,
                    limit: limitNum,
                    totalPages: Math.ceil(total / limitNum)
                }
            });
        }

        const payments = allPayments.slice(offset, offset + limitNum).map((data) => ({
            ...data,
            paymentDate: serializePaymentDate(data.paymentDate)
        }));

        res.json({
            success: true,
            data: payments,
            pagination: {
                total,
                page: pageNum,
                limit: limitNum,
                totalPages: Math.ceil(total / limitNum)
            }
        });

    } catch (error) {
        console.error('Get payment history error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch payment history'
        });
    }
};

/**
 * GET /api/payments/:paymentId
 * Get details of a specific payment
 */
const getPaymentDetails = async (req, res) => {
    try {
        const userId = req.user.id;
        const { paymentId } = req.params;

        const lookup = await loadAuthorizedPayment(paymentId, userId);
        if (lookup.errorStatus) {
            return res.status(lookup.errorStatus).json({
                success: false,
                error: lookup.error
            });
        }
        const payment = lookup.payment;

        res.json({
            success: true,
            data: {
                ...payment,
                paymentDate: serializePaymentDate(payment.paymentDate)
            }
        });

    } catch (error) {
        console.error('Get payment details error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch payment details'
        });
    }
};

/**
 * GET /api/payments/:paymentId/receipt
 * Generate and download payment receipt as PDF
 */
const downloadReceipt = async (req, res) => {
    try {
        const userId = req.user.id;
        const { paymentId } = req.params;

        const lookup = await loadAuthorizedPayment(paymentId, userId);
        if (lookup.errorStatus) {
            return res.status(lookup.errorStatus).json({
                success: false,
                error: lookup.error
            });
        }
        const payment = lookup.payment;

        // Create PDF
        const pdfDoc = new PDFDocument({ margin: 50 });
        const safePaymentId = String(paymentId || 'receipt').replace(/[^a-zA-Z0-9_-]/g, '');
        const filename = `receipt-${safePaymentId || 'payment'}.pdf`;

        // Set response headers. pipe(res) bypasses the index.js send-time
        // Cache-Control wrapper, so set it here before streaming the PDF.
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Cache-Control', 'private, no-store');

        // Pipe PDF to response. Once headers are sent a JSON error body is impossible, so
        // a failure while rendering has to abort the download instead.
        pdfDoc.on('error', (pdfError) => {
            console.error('Receipt PDF error:', pdfError);
            res.destroy(pdfError);
        });
        pdfDoc.pipe(res);

        // Header
        pdfDoc
            .fontSize(20)
            .font('Helvetica-Bold')
            .text('ITER COLLEGE', { align: 'center' })
            .fontSize(16)
            // No gateway confirms payments, so a pending one is an acknowledgement of what
            // the student declared, not proof of payment.
            .text(payment.status === 'completed' ? 'Payment Receipt' : 'Payment Acknowledgement (pending confirmation)', { align: 'center' })
            .moveDown(2);

        // Payment details. Records now store ISO strings (which have no
        // toDate), so parse the value instead of falling back to today.
        const paymentDate = toPaymentDate(payment.paymentDate);
        
        pdfDoc
            .fontSize(12)
            .font('Helvetica-Bold')
            .text('Receipt Details', { underline: true })
            .moveDown(0.5)
            .font('Helvetica');

        const details = [
            { label: 'Payment ID:', value: payment.paymentId },
            { label: 'Transaction ID:', value: payment.transactionId },
            { label: 'Date:', value: paymentDate.toLocaleDateString('en-IN') },
            { label: 'Time:', value: paymentDate.toLocaleTimeString('en-IN') },
            { label: '', value: '' },
            { label: 'Student Name:', value: payment.studentName },
            { label: 'Registration No:', value: payment.studentRegNo },
            { label: 'Email:', value: payment.studentEmail },
            { label: '', value: '' },
            { label: 'Semester:', value: payment.semester },
            { label: 'Category:', value: payment.category },
            { label: 'Payment Method:', value: payment.paymentMethod },
            { label: 'Description:', value: payment.description || 'N/A' },
            { label: '', value: '' },
            // Built-in PDF fonts (Helvetica) have no rupee glyph: "₹" printed as garbage.
            { label: 'Amount:', value: `Rs. ${(Number(payment.amount) || 0).toFixed(2)}` },
            { label: 'Status:', value: String(payment.status || '').toUpperCase() }
        ];

        details.forEach(item => {
            if (item.label === '' && item.value === '') {
                pdfDoc.moveDown(0.5);
            } else {
                pdfDoc
                    .font('Helvetica-Bold')
                    .text(item.label, { continued: true, width: 200 })
                    .font('Helvetica')
                    // Legacy records may hold non-strings; pdfkit throws on
                    // objects after headers are sent, so coerce first.
                    .text(item.value === undefined || item.value === null ? 'N/A' : String(item.value));
            }
        });

        // Footer
        pdfDoc
            .moveDown(3)
            .fontSize(10)
            .text('This is a computer-generated receipt and does not require a signature.', { align: 'center' })
            .text(`Generated on: ${new Date().toLocaleString('en-IN')}`, { align: 'center' });

        // Finalize PDF
        pdfDoc.end();

    } catch (error) {
        console.error('Download receipt error:', error);
        if (res.headersSent) {
            res.destroy(error);
            return;
        }
        res.status(500).json({
            success: false,
            error: 'Failed to generate receipt'
        });
    }
};

/**
 * GET /api/payments/stats
 * Get payment statistics for current student
 */
const getPaymentStats = async (req, res) => {
    try {
        const userId = req.user.id;

        // Get all payments for user via firebase-data.service
        const userPayments = await listRecords('payments', {
            filters: [{ field: 'userId', value: userId }]
        });

        let totalPaid = 0;
        let totalPayments = 0;
        let pendingPayments = 0;
        const categoryBreakdown = {};

        userPayments.forEach((payment) => {
            const amount = Number(payment.amount) || 0;
            totalPayments++;

            if (payment.status === 'completed') {
                totalPaid += amount;
            } else if (payment.status === 'pending') {
                pendingPayments++;
            }

            if (typeof payment.category === 'string' && payment.category) {
                if (!categoryBreakdown[payment.category]) {
                    categoryBreakdown[payment.category] = 0;
                }
                categoryBreakdown[payment.category] += amount;
            }
        });

        res.json({
            success: true,
            data: {
                totalPaid,
                totalPayments,
                pendingPayments,
                categoryBreakdown
            }
        });

    } catch (error) {
        console.error('Get payment stats error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch payment statistics'
        });
    }
};

module.exports = {
    createPayment,
    getPaymentHistory,
    getPaymentDetails,
    downloadReceipt,
    getPaymentStats
};
