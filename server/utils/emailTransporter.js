/**
 * Shared Nodemailer SMTP transporter & URL helpers for Sonashi HRMS.
 * Reuses EMAIL_USER and EMAIL_PASS environment variables without hardcoding
 * credentials or exposing secrets in logs.
 */

const nodemailer = require('nodemailer');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmail(email) {
    if (!email || typeof email !== 'string') return false;
    const clean = email.trim().toLowerCase();
    if (!clean || clean.includes('placeholder') || clean.includes('import.hrms')) return false;
    return EMAIL_RE.test(clean);
}

/**
 * Safely read and validate SMTP credentials from environment variables.
 * Never logs or exposes the password value.
 */
function getConfiguredSmtpCredentials() {
    const user = String(process.env.EMAIL_USER || '').trim();
    // Gmail App Passwords are often formatted with spaces ("xxxx xxxx xxxx xxxx").
    const pass = String(process.env.EMAIL_PASS || '').replace(/\s+/g, '').trim();
    const host = String(process.env.SMTP_HOST || 'smtp.gmail.com').trim();
    const port = Number(process.env.SMTP_PORT) || 587;
    const secure = process.env.SMTP_SECURE === 'true' || port === 465;

    if (!user && !pass) {
        return { valid: false, reason: 'missing_credentials', error: 'EMAIL_USER and EMAIL_PASS are not configured', host, port, secure };
    }
    if (!user || !EMAIL_RE.test(user)) {
        return { valid: false, reason: 'invalid_user', error: 'EMAIL_USER is missing or not a valid email address', host, port, secure };
    }
    if (!pass) {
        return { valid: false, reason: 'missing_password', error: 'EMAIL_PASS is not configured', host, port, secure };
    }

    return { valid: true, user, pass, host, port, secure };
}

/**
 * Shared Nodemailer Gmail SMTP transporter.
 * Returns null if credentials are missing or invalid.
 */
function getLeaveTransporter() {
    const cfg = getConfiguredSmtpCredentials();
    if (!cfg.valid) {
        console.warn(`[Email] SMTP transporter unavailable (${cfg.reason}): ${cfg.error}`);
        return null;
    }

    return nodemailer.createTransport({
        host: cfg.host,
        port: cfg.port,
        secure: cfg.secure,
        auth: {
            user: cfg.user,
            pass: cfg.pass,
        },
        tls: {
            rejectUnauthorized: process.env.SMTP_TLS_REJECT_UNAUTHORIZED === 'true',
        },
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 20000,
    });
}

/**
 * Formats an SMTP error safely, preserving useful diagnostic context without leaking secrets.
 */
function formatSmtpError(err) {
    if (!err) return 'Unknown SMTP error';
    const rawMsg = String(err.message || err || 'Unknown SMTP error');
    const code = err.code ? String(err.code) : '';
    const responseCode = err.responseCode ? Number(err.responseCode) : null;

    if (code === 'EAUTH' || responseCode === 535 || /535[- ]5\.7\.8|BadCredentials/i.test(rawMsg)) {
        return `SMTP authentication failed (${responseCode || code || 'EAUTH'}): ${rawMsg}`;
    }
    if (code === 'ETIMEDOUT' || code === 'ECONNECTION' || code === 'ECONNREFUSED' || code === 'ESOCKET') {
        return `SMTP connection error (${code}): ${rawMsg}`;
    }
    return rawMsg;
}

/**
 * Dispatches one mail and verifies SMTP acceptance. Never throws.
 */
async function sendMailChecked(transporter, mailOptions) {
    if (!transporter || typeof transporter.sendMail !== 'function') {
        return {
            ok: false,
            error: 'SMTP transporter unavailable or missing credentials',
            code: 'NO_TRANSPORTER',
        };
    }

    try {
        const info = await transporter.sendMail(mailOptions);
        const accepted = Array.isArray(info?.accepted) ? info.accepted : [];
        const rejected = Array.isArray(info?.rejected) ? info.rejected : [];

        if (rejected.length > 0 && accepted.length === 0) {
            return {
                ok: false,
                error: `SMTP rejected recipient(s): ${rejected.join(', ')}`,
                code: 'RECIPIENT_REJECTED',
                accepted,
                rejected,
                response: info?.response || '',
            };
        }

        return {
            ok: true,
            messageId: info?.messageId || null,
            accepted,
            rejected,
            response: info?.response || '',
        };
    } catch (err) {
        return {
            ok: false,
            error: formatSmtpError(err),
            code: err?.code || null,
            responseCode: err?.responseCode || null,
        };
    }
}

let runtimeUrlOverrides = {
    backendUrl: '',
    frontendUrl: '',
};
let detectedBackendUrl = '';

function normalizeBaseUrl(raw) {
    const clean = String(raw || '').trim();
    return clean ? clean.replace(/\/+$/, '') : '';
}

function setDetectedBackendUrlFromRequest(req) {
    if (!req || typeof req.get !== 'function') return;
    const rawHost = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    if (!rawHost || /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(rawHost)) return;
    const rawProto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim().toLowerCase();
    const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
    detectedBackendUrl = normalizeBaseUrl(`${proto}://${rawHost}`);
}

function getDetectedBackendUrl() {
    return detectedBackendUrl;
}

function setRuntimeEmailUrls({ backendUrl, frontendUrl } = {}) {
    if (backendUrl !== undefined) {
        runtimeUrlOverrides.backendUrl = normalizeBaseUrl(backendUrl);
    }
    if (frontendUrl !== undefined) {
        runtimeUrlOverrides.frontendUrl = normalizeBaseUrl(frontendUrl);
    }
}

/**
 * Production/configured backend URL from UI settings, environment variables, or request host.
 * Never invents a localhost URL when unset.
 */
function getBackendBaseUrl(overrideUrl) {
    const explicit = normalizeBaseUrl(overrideUrl);
    if (explicit) return explicit;
    if (runtimeUrlOverrides.backendUrl) return runtimeUrlOverrides.backendUrl;
    return normalizeBaseUrl(process.env.BACKEND_URL || process.env.SERVER_URL) || detectedBackendUrl;
}

/**
 * Production/configured frontend URL from UI settings or environment variables.
 * Never invents a localhost URL when unset.
 */
function getFrontendBaseUrl(overrideUrl) {
    const explicit = normalizeBaseUrl(overrideUrl);
    if (explicit) return explicit;
    if (runtimeUrlOverrides.frontendUrl) return runtimeUrlOverrides.frontendUrl;
    return normalizeBaseUrl(process.env.FRONTEND_URL || process.env.CLIENT_URL);
}

function leaveManagementUrl(overrideFrontendUrl) {
    const base = getFrontendBaseUrl(overrideFrontendUrl);
    return base ? `${base}/leave-requests` : '';
}

module.exports = {
    EMAIL_RE,
    isValidEmail,
    getConfiguredSmtpCredentials,
    getLeaveTransporter,
    formatSmtpError,
    sendMailChecked,
    setRuntimeEmailUrls,
    setDetectedBackendUrlFromRequest,
    getDetectedBackendUrl,
    getBackendBaseUrl,
    getFrontendBaseUrl,
    leaveManagementUrl,
};
