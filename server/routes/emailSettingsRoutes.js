const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const Employee = require('../models/Employee');
const {
    getEmailEnvironmentDiagnostics,
    getEmailSettings,
    updateEmailSettings,
    testSmtpConnection,
    sendTestEmail,
    queryEmailDeliveryLogs,
    retryEmailDeliveryLog,
} = require('../services/emailSettingsService');

const router = express.Router();

function requireAdmin(req, res, next) {
    const role = String(req.user?.role || '').toLowerCase().trim();
    if (role !== 'admin') {
        return res.status(403).json({
            message: 'Access denied. Only Admins can access Email Notification Settings.',
        });
    }
    next();
}

router.use(authMiddleware, requireAdmin);

// GET /api/email-settings — Fetch settings, diagnostics, and employee directory for manager mapping
router.get('/', async (req, res) => {
    try {
        const [settings, employeeOptions] = await Promise.all([
            getEmailSettings({ forceFresh: true }),
            Employee.find({ emailId: { $nin: [null, ''] } })
                .select('_id employeeId employeeName department emailId')
                .sort({ employeeName: 1 })
                .lean()
                .catch(() => []),
        ]);
        const diagnostics = getEmailEnvironmentDiagnostics(settings);
        res.json({
            settings,
            diagnostics,
            employeeOptions: (employeeOptions || []).filter(
                (e) => e.emailId && !String(e.emailId).includes('placeholder')
            ),
        });
    } catch (err) {
        console.error('[EmailSettings] GET / error:', err?.message || err);
        res.status(err.statusCode || 500).json({ message: err.message || 'Failed to load email settings' });
    }
});

// PUT /api/email-settings — Update managers, HR recipients, or workflow toggles
router.put('/', async (req, res) => {
    try {
        const updated = await updateEmailSettings(req.body || {}, req.user);
        const diagnostics = getEmailEnvironmentDiagnostics(updated);
        res.json({
            message: 'Email notification settings updated successfully.',
            settings: updated,
            diagnostics,
        });
    } catch (err) {
        console.error('[EmailSettings] PUT / error:', err?.message || err);
        res.status(err.statusCode || 500).json({ message: err.message || 'Failed to update email settings' });
    }
});

// GET /api/email-settings/diagnostics — Safe environment diagnostics (no credentials exposed)
router.get('/diagnostics', async (req, res) => {
    try {
        const settings = await getEmailSettings();
        res.json(getEmailEnvironmentDiagnostics(settings));
    } catch (err) {
        res.status(500).json({ message: err.message || 'Failed to read diagnostics' });
    }
});

// POST /api/email-settings/test-smtp — Verify SMTP handshake without sending email
router.post('/test-smtp', async (req, res) => {
    try {
        const result = await testSmtpConnection();
        res.status(result.ok ? 200 : 200).json(result);
    } catch (err) {
        console.error('[EmailSettings] POST /test-smtp error:', err?.message || err);
        res.status(500).json({ ok: false, error: err.message || 'SMTP connection test failed' });
    }
});

// POST /api/email-settings/test-email — Send diagnostic test email & record log
router.post('/test-email', async (req, res) => {
    try {
        const { recipientEmail } = req.body || {};
        const result = await sendTestEmail({ recipientEmail, actorUser: req.user });
        res.status(result.ok ? 200 : 502).json(result);
    } catch (err) {
        console.error('[EmailSettings] POST /test-email error:', err?.message || err);
        res.status(err.statusCode || 500).json({
            ok: false,
            error: err.message || 'Failed to send test email',
        });
    }
});

// GET /api/email-settings/logs — Fetch paginated, filtered email delivery logs
router.get('/logs', async (req, res) => {
    try {
        const result = await queryEmailDeliveryLogs(req.query || {});
        res.json(result);
    } catch (err) {
        console.error('[EmailSettings] GET /logs error:', err?.message || err);
        res.status(500).json({ message: err.message || 'Failed to fetch email delivery logs' });
    }
});

// POST /api/email-settings/logs/:id/retry — Safely retry a failed email delivery log
router.post('/logs/:id/retry', async (req, res) => {
    try {
        const result = await retryEmailDeliveryLog(req.params.id, { actorUser: req.user });
        res.status(result.statusCode || (result.ok ? 200 : 400)).json(result);
    } catch (err) {
        console.error('[EmailSettings] POST /logs/:id/retry error:', err?.message || err);
        res.status(500).json({ ok: false, error: err.message || 'Failed to retry email delivery' });
    }
});

module.exports = router;
module.exports.requireAdmin = requireAdmin;
