/**
 * Payment Controller
 * Handles student payment operations: create, view, history, receipt generation
 */

const crypto = require('crypto');
const { db, admin } = require('../database/firebase');
const PDFDocument = require('pdfkit');

const DUPLICATE_WINDOW_MS = 60 * 1000;

/**
 * POST /api/payments
 * Create a new payment record
 */
const createPayment = async (req, res) => {
    try {
        const userId = req.user.id;
        const { amount, semester, category, paymentMethod, description } = req.body;

        // Validation
        if (!amount || !semester || !category || !paymentMethod) {
            return res.status(400).json({
                success: false,
                error: 'Amount, semester, category, and payment method are required'
            });
        }

        // Validate amount
        const parsedAmount = parseFloat(amount);
        if (isNaN(parsedAmount) || parsedAmount <= 0) {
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

        // The same payment submitted twice within a minute (double click, retry after a
        // slow response) is almost certainly one intended payment, not two. There is no
        // gateway to de-duplicate it, so refuse the repeat instead of recording it twice.
        const sameAsBefore = await db.collection('payments')
            .where('userId', '==', userId)
            .where('category', '==', category)
            .where('amount', '==', parsedAmount)
            .get();
        const cutoff = Date.now() - DUPLICATE_WINDOW_MS;
        const duplicate = sameAsBefore.docs.find((doc) => {
            const created = doc.data().createdAt;
            const millis = created && typeof created.toDate === 'function' ? created.toDate().getTime() : Date.parse(created);
            return Number.isFinite(millis) && millis >= cutoff;
        });
        if (duplicate) {
            return res.status(409).json({
                success: false,
                code: 'DUPLICATE_PAYMENT',
                error: 'An identical payment was just recorded. Check your payment history before submitting it again.'
            });
        }

        // Generate collision-proof payment ID
        const paymentId = `PAY${crypto.randomUUID().replace(/-/g, '')}`;

        // Create payment record
        const payment = {
            paymentId,
            userId,
            studentName: req.user.name,
            studentEmail: req.user.email,
            studentRegNo: req.user.registration_number || req.user.reg_no || req.user.student_id || 'N/A',
            amount: parsedAmount,
            semester,
            category,
            paymentMethod,
            description: description || '',
            // ponytail: no gateway verification -> verify via gateway webhook before marking completed
            status: req.user.role === 'admin' ? 'completed' : 'pending',
            transactionId: `TXN${crypto.randomUUID().replace(/-/g, '')}`,
            paymentDate: admin.firestore.FieldValue.serverTimestamp(),
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            // Admin reconciliation fields
            reconciled: false,
            reconciledBy: null,
            reconciledAt: null,
            notes: ''
        };

        // Save to Firestore
        await db.collection('payments').doc(paymentId).set(payment);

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
        const { page = 1, limit = 20, status, category } = req.query;

        // Build base query
        let query = db.collection('payments')
            .where('userId', '==', userId);

        // Apply filters
        if (status) {
            query = query.where('status', '==', status);
        }
        if (category) {
            query = query.where('category', '==', category);
        }

        // Get total count (for pagination)
        const countSnapshot = await query.get();
        const total = countSnapshot.size;

        // Apply ordering and pagination
        query = query.orderBy('paymentDate', 'desc');
        
        const pageNum = Math.max(1, parseInt(page) || 1);
        const limitNum = Math.max(1, Math.min(100, parseInt(limit) || 10));
        const offset = (pageNum - 1) * limitNum;

        if (offset >= total) {
            return res.json({
                success: true,
                data: [],
                pagination: {
                    total: total,
                    page: pageNum,
                    limit: limitNum,
                    totalPages: Math.ceil(total / limitNum)
                }
            });
        }

        if (offset > 0) {
            // Get documents for pagination offset
            const offsetSnapshot = await query.limit(offset).get();
            if (!offsetSnapshot.empty) {
                const lastVisible = offsetSnapshot.docs[offsetSnapshot.docs.length - 1];
                query = query.startAfter(lastVisible);
            }
        }
        
        query = query.limit(limitNum);

        // Get paginated data
        const snapshot = await query.get();
        
        const payments = [];
        snapshot.forEach(doc => {
            const data = doc.data();
            payments.push({
                id: doc.id,
                ...data,
                paymentDate: data.paymentDate?.toDate?.() || new Date()
            });
        });

        res.json({
            success: true,
            data: payments,
            pagination: {
                total: total,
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

        // Get payment
        const doc = await db.collection('payments').doc(paymentId).get();

        if (!doc.exists) {
            return res.status(404).json({
                success: false,
                error: 'Payment not found'
            });
        }

        const payment = doc.data();

        // Check if payment belongs to user
        if (payment.userId !== userId) {
            return res.status(403).json({
                success: false,
                error: 'Unauthorized access to payment'
            });
        }

        res.json({
            success: true,
            data: {
                id: doc.id,
                ...payment,
                paymentDate: payment.paymentDate?.toDate?.() || new Date()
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

        // Get payment
        const doc = await db.collection('payments').doc(paymentId).get();

        if (!doc.exists) {
            return res.status(404).json({
                success: false,
                error: 'Payment not found'
            });
        }

        const payment = doc.data();

        // Check if payment belongs to user
        if (payment.userId !== userId) {
            return res.status(403).json({
                success: false,
                error: 'Unauthorized access to payment'
            });
        }

        // Create PDF
        const pdfDoc = new PDFDocument({ margin: 50 });
        const filename = `receipt-${paymentId}.pdf`;

        // Set response headers
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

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

        // Payment details
        const paymentDate = payment.paymentDate?.toDate?.() || new Date();
        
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
            { label: 'Amount:', value: `Rs. ${Number(payment.amount).toFixed(2)}` },
            { label: 'Status:', value: payment.status.toUpperCase() }
        ];

        details.forEach(item => {
            if (item.label === '' && item.value === '') {
                pdfDoc.moveDown(0.5);
            } else {
                pdfDoc
                    .font('Helvetica-Bold')
                    .text(item.label, { continued: true, width: 200 })
                    .font('Helvetica')
                    .text(item.value);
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

        // Get all payments for user
        const snapshot = await db.collection('payments')
            .where('userId', '==', userId)
            .get();

        let totalPaid = 0;
        let totalPayments = 0;
        let pendingPayments = 0;
        const categoryBreakdown = {};

        snapshot.forEach(doc => {
            const payment = doc.data();
            totalPayments++;
            
            if (payment.status === 'completed') {
                totalPaid += payment.amount;
            } else if (payment.status === 'pending') {
                pendingPayments++;
            }

            // Category breakdown
            if (!categoryBreakdown[payment.category]) {
                categoryBreakdown[payment.category] = 0;
            }
            categoryBreakdown[payment.category] += payment.amount;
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
