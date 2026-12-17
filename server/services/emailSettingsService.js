const mongoose = require('mongoose');
const EmailNotificationSettings = require('../models/EmailNotificationSettings');
const EmailDeliveryLog = require('../models/EmailDeliveryLog');
const Employee = require('../models/Employee');
const User = require('../models/User');
const LeaveRequest = require('../models/LeaveRequest');
const {
    isValidEmail,
    getConfiguredSmtpCredentials,
    getLeaveTransporter,
    formatSmtpError,
    sendMailChecked,
    setRuntimeEmailUrls,
    getDetectedBackendUrl,
    getBackendBaseUrl,
    getFrontendBaseUrl,
} = require('../utils/emailTransporter');

const DEFAULT_WORKFLOWS = Object.freeze({
    leaveRequestSubmitted: true,
    managerApprovalNotification: true,
    hrLeaveRequestNotification: true,
    leaveApprovedNotification: true,
    leaveRejectedNotification: true,
    leaveReminderNotification: true,
});

const INITIAL_MANAGER_SEED = [
    { managerName: 'Kailash', email: 'kailash@sonashi.ae', active: true },
    { managerName: 'Mahesh', email: 'mahesh@sonashi.ae', active: true },
];

const SETTINGS_CACHE_TTL_MS = 15000;
let settingsCache = null;
let settingsCacheAt = 0;

function isDbConnected() {
    return mongoose.connection && mongoose.connection.readyState === 1;
}

function clearEmailSettingsCache() {
    settingsCache = null;
    settingsCacheAt = 0;
    setRuntimeEmailUrls({ backendUrl: '', frontendUrl: '' });
}

function setEmailSettingsCacheForTest(settings) {
    settingsCache = settings || null;
    settingsCacheAt = settings ? Date.now() : 0;
    setRuntimeEmailUrls({
        backendUrl: settings?.backendUrl || '',
        frontendUrl: settings?.frontendUrl || '',
    });
}

function normalizeHttpUrl(raw, fieldLabel) {
    const clean = String(raw || '').trim().replace(/\/+$/, '');
    if (!clean) return '';
    if (!/^https?:\/\//i.test(clean)) {
        const err = new Error(`Invalid ${fieldLabel}: must start with http:// or https://`);
        err.statusCode = 400;
        throw err;
    }
    try {
        new URL(clean);
    } catch (_) {
        const err = new Error(`Invalid ${fieldLabel}: "${raw}"`);
        err.statusCode = 400;
        throw err;
    }
    return clean;
}

function sanitizeSecretText(text) {
    let str = String(text || '');
    const rawPass = String(process.env.EMAIL_PASS || '');
    const cleanPass = rawPass.replace(/\s+/g, '').trim();
    const jwtSecret = String(process.env.JWT_SECRET || '');
    const mongoUri = String(process.env.MONGO_URI || '');

    [rawPass, cleanPass, jwtSecret, mongoUri].forEach((secret) => {
        if (secret && secret.length >= 4) {
            str = str.split(secret).join('[REDACTED]');
        }
    });
    return str;
}

function maskEmailAddress(email) {
    const clean = String(email || '').trim();
    if (!clean || !clean.includes('@')) return clean ? '***' : '';
    const [local, domain] = clean.split('@');
    if (local.length <= 2) return `${local[0] || '*'}***@${domain}`;
    return `${local.slice(0, 2)}***@${domain}`;
}

function normalizeWorkflows(raw = {}) {
    return {
        leaveRequestSubmitted: raw.leaveRequestSubmitted !== false,
        managerApprovalNotification: raw.managerApprovalNotification !== false,
        hrLeaveRequestNotification: raw.hrLeaveRequestNotification !== false,
        leaveApprovedNotification: raw.leaveApprovedNotification !== false,
        leaveRejectedNotification: raw.leaveRejectedNotification !== false,
        leaveReminderNotification: raw.leaveReminderNotification !== false,
    };
}

async function execLeanSafe(query) {
    if (!query) return null;
    let res = query;
    if (typeof res.lean === 'function') res = res.lean();
    if (typeof res?.then === 'function') res = await res;
    if (res && typeof res.lean === 'function') res = res.lean();
    if (typeof res?.then === 'function') res = await res;
    return res;
}

/**
 * Resolves safe SMTP & Hostinger production environment diagnostics
 * without ever returning credentials or secrets.
 */
function getEmailEnvironmentDiagnostics(settings = null) {
    const activeSettings = settings || settingsCache || {};
    const smtpCfg = getConfiguredSmtpCredentials();
    const emailUser = String(process.env.EMAIL_USER || '').trim();
    const hasPass = Boolean(String(process.env.EMAIL_PASS || '').replace(/\s+/g, '').trim());

    const uiBackendUrl = String(activeSettings.backendUrl || '').trim().replace(/\/+$/, '');
    const envBackendUrl = String(process.env.BACKEND_URL || process.env.SERVER_URL || '').trim().replace(/\/+$/, '');
    const autoBackendUrl = getDetectedBackendUrl();
    const backendUrl = uiBackendUrl || envBackendUrl || autoBackendUrl;
    const backendSource = uiBackendUrl ? 'ui' : (envBackendUrl ? 'env' : (autoBackendUrl ? 'auto' : 'unset'));

    const uiFrontendUrl = String(activeSettings.frontendUrl || '').trim().replace(/\/+$/, '');
    const envFrontendUrl = String(process.env.FRONTEND_URL || process.env.CLIENT_URL || '').trim().replace(/\/+$/, '');
    const frontendUrl = uiFrontendUrl || envFrontendUrl;
    const frontendSource = uiFrontendUrl ? 'ui' : (envFrontendUrl ? 'env' : 'unset');

    const uiHrEmail = isValidEmail(activeSettings.hrEmail) ? String(activeSettings.hrEmail).trim().toLowerCase() : '';
    const overrideHrEmail = (activeSettings.hrOverrideEnabled && isValidEmail(activeSettings.hrOverrideEmail))
        ? String(activeSettings.hrOverrideEmail).trim().toLowerCase()
        : '';
    const rawHrEmail = String(process.env.HR_EMAIL || '').trim();
    const envHrEmail = isValidEmail(rawHrEmail) ? rawHrEmail.toLowerCase() : '';
    const effectiveHrEmail = overrideHrEmail || uiHrEmail || envHrEmail || 'hr@sonashi.ae';
    const hrSource = overrideHrEmail ? 'override' : (uiHrEmail ? 'ui' : (envHrEmail ? 'env' : 'default'));

    const warnings = [];
    if (!smtpCfg.valid) {
        warnings.push(smtpCfg.error);
    }
    if (!backendUrl) {
        warnings.push('BACKEND_URL is not configured; email Approve/Reject action links will be omitted.');
    } else if (/localhost|127\.0\.0\.1/i.test(backendUrl) && process.env.NODE_ENV === 'production') {
        warnings.push('BACKEND_URL points to localhost in production.');
    }
    if (!frontendUrl) {
        warnings.push('FRONTEND_URL is not configured; portal links in emails will be omitted.');
    } else if (/localhost|127\.0\.0\.1/i.test(frontendUrl) && process.env.NODE_ENV === 'production') {
        warnings.push('FRONTEND_URL points to localhost in production.');
    }
    if (!overrideHrEmail && !uiHrEmail && !envHrEmail) {
        if (rawHrEmail && !isValidEmail(rawHrEmail)) {
            warnings.push(`HR_EMAIL "${rawHrEmail}" is not a valid email address; using fallback hr@sonashi.ae. Configure Primary HR Email below.`);
        } else {
            warnings.push('HR_EMAIL is not configured in UI or environment; using fallback hr@sonashi.ae. Configure Primary HR Email below.');
        }
    }

    return {
        nodeEnv: process.env.NODE_ENV || 'development',
        smtpConfigured: smtpCfg.valid,
        smtpStatusReason: smtpCfg.valid ? 'configured' : smtpCfg.reason,
        smtpHost: smtpCfg.host,
        smtpPort: smtpCfg.port,
        smtpSecure: smtpCfg.secure,
        emailUser: {
            set: Boolean(emailUser),
            valid: Boolean(emailUser && isValidEmail(emailUser)),
            masked: maskEmailAddress(emailUser),
        },
        emailPass: {
            set: hasPass,
        },
        backendUrl: {
            set: Boolean(backendUrl),
            value: backendUrl,
            source: backendSource,
            isLocalhost: /localhost|127\.0\.0\.1/i.test(backendUrl),
        },
        frontendUrl: {
            set: Boolean(frontendUrl),
            value: frontendUrl,
            source: frontendSource,
            isLocalhost: /localhost|127\.0\.0\.1/i.test(frontendUrl),
        },
        hrEmail: {
            envSet: Boolean(envHrEmail),
            envValue: rawHrEmail,
            uiSet: Boolean(uiHrEmail),
            uiValue: uiHrEmail,
            source: hrSource,
            effectiveDefault: effectiveHrEmail,
        },
        warnings,
    };
}

/**
 * Builds initial manager records dynamically from Employee collection (falling back
 * cleanly to configured initial managers only if DB seed hasn't been saved yet).
 */
async function buildInitialManagerSeed({ EmployeeModel = Employee } = {}) {
    const seeded = [];
    for (const base of INITIAL_MANAGER_SEED) {
        let emp = null;
        if (isDbConnected() && EmployeeModel?.findOne) {
            try {
                emp = await execLeanSafe(
                    EmployeeModel.findOne({
                        $or: [
                            { emailId: new RegExp(`^${base.email}$`, 'i') },
                            { employeeName: new RegExp(`^${base.managerName}`, 'i') },
                        ],
                    }).select('_id employeeId employeeName department emailId')
                );
            } catch (_) { }
        }
        seeded.push({
            managerName: emp?.employeeName || base.managerName,
            email: base.email,
            employeeId: emp?._id || null,
            employeeCode: emp?.employeeId || '',
            department: emp?.department || '',
            active: true,
            notes: '',
        });
    }
    return seeded;
}

/**
 * Reads singleton EmailNotificationSettings from DB (with short cache for runtime performance).
 * Safely returns defaults if MongoDB is disconnected (e.g., during unit tests).
 */
async function getEmailSettings(options = {}) {
    const SettingsModel = options.SettingsModel || EmailNotificationSettings;
    const EmployeeModel = options.EmployeeModel || Employee;
    const UserModel = options.UserModel || User;
    const forceFresh = Boolean(options.forceFresh);

    if (!forceFresh && settingsCache && Date.now() - settingsCacheAt < SETTINGS_CACHE_TTL_MS) {
        return settingsCache;
    }

    if (!options.SettingsModel && !isDbConnected()) {
        return {
            key: 'default',
            managers: INITIAL_MANAGER_SEED.map((m) => ({ ...m })),
            additionalHrEmails: [],
            hrOverrideEnabled: false,
            hrOverrideEmail: '',
            hrEmail: '',
            backendUrl: '',
            frontendUrl: '',
            workflows: { ...DEFAULT_WORKFLOWS },
            isPersisted: false,
        };
    }

    let doc = await execLeanSafe(SettingsModel.findOne({ key: 'default' }));
    if (!doc) {
        const seedManagers = await buildInitialManagerSeed({ EmployeeModel });
        doc = await SettingsModel.create({
            key: 'default',
            managers: seedManagers,
            additionalHrEmails: [],
            hrOverrideEnabled: false,
            hrOverrideEmail: '',
            hrEmail: '',
            backendUrl: '',
            frontendUrl: '',
            workflows: { ...DEFAULT_WORKFLOWS },
        });
        doc = typeof doc.toObject === 'function' ? doc.toObject() : doc;
    }

    // Resolve dynamic HR & Admin directory preview
    const hrEnvRaw = String(process.env.HR_EMAIL || '').trim();
    const primaryEnvHr = isValidEmail(hrEnvRaw) ? hrEnvRaw.toLowerCase() : 'hr@sonashi.ae';
    let systemAdminHrUsers = [];
    if (isDbConnected() && UserModel?.find) {
        try {
            const users = await execLeanSafe(
                UserModel.find({ role: { $in: ['admin', 'hr'] } }, 'username emailId role')
            );
            systemAdminHrUsers = (users || [])
                .filter((u) => isValidEmail(u.emailId))
                .map((u) => ({
                    username: u.username,
                    email: u.emailId.trim().toLowerCase(),
                    role: u.role,
                }));
        } catch (_) { }
    }

    const normalized = {
        ...doc,
        managers: Array.isArray(doc.managers) ? doc.managers : [],
        additionalHrEmails: Array.isArray(doc.additionalHrEmails) ? doc.additionalHrEmails : [],
        hrOverrideEnabled: Boolean(doc.hrOverrideEnabled),
        hrOverrideEmail: String(doc.hrOverrideEmail || '').trim().toLowerCase(),
        hrEmail: isValidEmail(doc.hrEmail) ? String(doc.hrEmail).trim().toLowerCase() : '',
        backendUrl: String(doc.backendUrl || '').trim().replace(/\/+$/, ''),
        frontendUrl: String(doc.frontendUrl || '').trim().replace(/\/+$/, ''),
        workflows: normalizeWorkflows(doc.workflows),
        envHrEmail: primaryEnvHr,
        systemAdminHrUsers,
        isPersisted: true,
    };

    settingsCache = normalized;
    settingsCacheAt = Date.now();
    setRuntimeEmailUrls({
        backendUrl: normalized.backendUrl,
        frontendUrl: normalized.frontendUrl,
    });
    return normalized;
}

/**
 * Validates and persists EmailNotificationSettings updates.
 */
async function updateEmailSettings(payload = {}, actorUser = null, options = {}) {
    const SettingsModel = options.SettingsModel || EmailNotificationSettings;
    const EmployeeModel = options.EmployeeModel || Employee;
    const existing = await getEmailSettings({ ...options, forceFresh: true });

    const updateDoc = {
        updatedBy: actorUser?._id || actorUser?.id || null,
    };

    // 1. Validate Manager Recipients
    if (payload.managers !== undefined) {
        if (!Array.isArray(payload.managers)) {
            const err = new Error('managers must be an array');
            err.statusCode = 400;
            throw err;
        }
        const seenEmails = new Set();
        const cleanedManagers = [];
        for (const item of payload.managers) {
            const managerName = String(item?.managerName || '').trim();
            const email = String(item?.email || '').trim().toLowerCase();
            if (!managerName) {
                const err = new Error('Each manager entry must have a managerName');
                err.statusCode = 400;
                throw err;
            }
            if (!isValidEmail(email)) {
                const err = new Error(`Invalid manager email address: "${item?.email || ''}"`);
                err.statusCode = 400;
                throw err;
            }
            if (seenEmails.has(email)) {
                const err = new Error(`Duplicate manager email address: "${email}"`);
                err.statusCode = 400;
                throw err;
            }
            seenEmails.add(email);

            let employeeId = item?.employeeId && mongoose.isValidObjectId(item.employeeId) ? item.employeeId : null;
            let employeeCode = String(item?.employeeCode || '').trim();
            let department = String(item?.department || '').trim();

            if (!employeeId && isDbConnected() && EmployeeModel?.findOne) {
                try {
                    const matchedEmp = await execLeanSafe(
                        EmployeeModel.findOne({
                            $or: [
                                { emailId: new RegExp(`^${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
                                { employeeName: new RegExp(`^${managerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
                            ],
                        }).select('_id employeeId department')
                    );
                    if (matchedEmp) {
                        employeeId = matchedEmp._id;
                        employeeCode = employeeCode || matchedEmp.employeeId || '';
                        department = department || matchedEmp.department || '';
                    }
                } catch (_) { }
            }

            cleanedManagers.push({
                managerName,
                email,
                employeeId,
                employeeCode,
                department,
                active: item?.active !== false,
                notes: String(item?.notes || '').trim(),
            });
        }
        updateDoc.managers = cleanedManagers;
    }

    // 2. Validate HR Configuration & Additional HR Recipients
    if (payload.additionalHrEmails !== undefined) {
        if (!Array.isArray(payload.additionalHrEmails)) {
            const err = new Error('additionalHrEmails must be an array');
            err.statusCode = 400;
            throw err;
        }
        const seenHr = new Set();
        const cleanedHr = [];
        for (const item of payload.additionalHrEmails) {
            const email = String(typeof item === 'string' ? item : item?.email || '').trim().toLowerCase();
            const label = String((typeof item === 'object' ? item?.label : '') || 'HR Recipient').trim();
            if (!isValidEmail(email)) {
                const err = new Error(`Invalid HR email address: "${typeof item === 'string' ? item : item?.email || ''}"`);
                err.statusCode = 400;
                throw err;
            }
            if (seenHr.has(email)) {
                const err = new Error(`Duplicate HR email address: "${email}"`);
                err.statusCode = 400;
                throw err;
            }
            seenHr.add(email);
            cleanedHr.push({
                label: label || 'HR Recipient',
                email,
                active: typeof item === 'object' ? item?.active !== false : true,
            });
        }
        updateDoc.additionalHrEmails = cleanedHr;
    }

    if (payload.hrOverrideEnabled !== undefined) {
        updateDoc.hrOverrideEnabled = Boolean(payload.hrOverrideEnabled);
    }
    if (payload.hrOverrideEmail !== undefined) {
        const overrideEmail = String(payload.hrOverrideEmail || '').trim().toLowerCase();
        const overrideOn = payload.hrOverrideEnabled !== undefined ? Boolean(payload.hrOverrideEnabled) : existing.hrOverrideEnabled;
        if (overrideOn && !isValidEmail(overrideEmail)) {
            const err = new Error(`Invalid HR override email address: "${payload.hrOverrideEmail}"`);
            err.statusCode = 400;
            throw err;
        }
        if (overrideEmail && !isValidEmail(overrideEmail)) {
            const err = new Error(`Invalid HR override email address: "${payload.hrOverrideEmail}"`);
            err.statusCode = 400;
            throw err;
        }
        updateDoc.hrOverrideEmail = overrideEmail;
    }

    // 2b. Validate UI-Configurable Primary HR Email & Application URLs
    if (payload.hrEmail !== undefined) {
        const cleanHrEmail = String(payload.hrEmail || '').trim().toLowerCase();
        if (cleanHrEmail && !isValidEmail(cleanHrEmail)) {
            const err = new Error(`Invalid primary HR email address: "${payload.hrEmail}"`);
            err.statusCode = 400;
            throw err;
        }
        updateDoc.hrEmail = cleanHrEmail;
    }
    if (payload.backendUrl !== undefined) {
        updateDoc.backendUrl = normalizeHttpUrl(payload.backendUrl, 'Backend URL');
    }
    if (payload.frontendUrl !== undefined) {
        updateDoc.frontendUrl = normalizeHttpUrl(payload.frontendUrl, 'Frontend URL');
    }

    // 3. Validate Notification Workflows
    if (payload.workflows !== undefined) {
        if (!payload.workflows || typeof payload.workflows !== 'object') {
            const err = new Error('workflows must be an object');
            err.statusCode = 400;
            throw err;
        }
        updateDoc.workflows = normalizeWorkflows({
            ...existing.workflows,
            ...payload.workflows,
        });
    }

    await SettingsModel.findOneAndUpdate(
        { key: 'default' },
        { $set: updateDoc },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    clearEmailSettingsCache();
    return getEmailSettings({ ...options, forceFresh: true });
}

/**
 * Checks whether a specific notification workflow event is enabled.
 */
async function isWorkflowEnabled(workflowKey, options = {}) {
    if (!workflowKey) return true;
    try {
        const settings = options.settings || await getEmailSettings(options);
        if (!settings?.workflows) return true;
        return settings.workflows[workflowKey] !== false;
    } catch (_) {
        return true;
    }
}

/**
 * Returns active approval manager mappings from settings (or cached settings in unit tests).
 */
function getConfiguredManagersSync() {
    if (settingsCache && Array.isArray(settingsCache.managers)) {
        return settingsCache.managers;
    }
    return null;
}

/**
 * Returns additional HR emails + optional override from cached or live settings.
 */
async function getConfiguredHrOptions(options = {}) {
    const settings = options.settings || await getEmailSettings(options);
    const additional = (settings?.additionalHrEmails || [])
        .filter((h) => h && h.active !== false && isValidEmail(h.email))
        .map((h) => h.email.trim().toLowerCase());
    return {
        hrOverrideEnabled: Boolean(settings?.hrOverrideEnabled && isValidEmail(settings?.hrOverrideEmail)),
        hrOverrideEmail: settings?.hrOverrideEmail ? settings.hrOverrideEmail.trim().toLowerCase() : '',
        hrEmail: isValidEmail(settings?.hrEmail) ? settings.hrEmail.trim().toLowerCase() : '',
        additionalHrEmails: additional,
    };
}

/**
 * Tests live SMTP connectivity via `transporter.verify()` without revealing credentials.
 */
async function testSmtpConnection({ transporter: injectedTransporter } = {}) {
    const diag = getEmailEnvironmentDiagnostics();
    const transporter = injectedTransporter !== undefined ? injectedTransporter : getLeaveTransporter();

    if (!transporter) {
        return {
            ok: false,
            code: diag.smtpStatusReason === 'configured' ? 'NO_TRANSPORTER' : diag.smtpStatusReason.toUpperCase(),
            error: diag.warnings[0] || 'SMTP transporter unavailable or missing credentials.',
            diagnosticHint: 'Configure valid EMAIL_USER and Gmail App Password in EMAIL_PASS in Hostinger environment variables and restart the Node.js server.',
            diagnostics: diag,
        };
    }

    try {
        if (typeof transporter.verify === 'function') {
            await transporter.verify();
        }
        return {
            ok: true,
            message: `SMTP connection verified successfully (${diag.smtpHost}:${diag.smtpPort}, user ${diag.emailUser.masked || 'configured'}).`,
            host: diag.smtpHost,
            port: diag.smtpPort,
            secure: diag.smtpSecure,
            diagnostics: diag,
        };
    } catch (err) {
        const formatted = sanitizeSecretText(formatSmtpError(err));
        const isAuth = err?.code === 'EAUTH' || err?.responseCode === 535 || /535|BadCredentials/i.test(formatted);
        return {
            ok: false,
            code: err?.code || (err?.responseCode ? String(err.responseCode) : 'SMTP_VERIFY_FAILED'),
            responseCode: err?.responseCode || null,
            error: formatted,
            diagnosticHint: isAuth
                ? 'Gmail rejected EMAIL_USER/EMAIL_PASS (EAUTH 535). Generate a 16-character Gmail App Password for EMAIL_USER, update EMAIL_PASS in Hostinger, and restart the backend.'
                : 'Check Hostinger outbound SMTP firewall/port settings (587 STARTTLS or 465 SSL) and host connectivity.',
            diagnostics: diag,
        };
    }
}

/**
 * Records a delivery log entry cleanly (non-throwing; skips DB write in disconnected unit tests unless LogModel injected).
 */
async function recordEmailDeliveryLog(entry = {}, options = {}) {
    const LogModel = options.LogModel || EmailDeliveryLog;
    if (!options.LogModel && !isDbConnected()) {
        return null;
    }
    if (!LogModel?.create || !entry?.recipientEmail) return null;

    try {
        const doc = {
            leaveRequestId: entry.leaveRequestId && mongoose.isValidObjectId(entry.leaveRequestId)
                ? entry.leaveRequestId
                : null,
            leaveRef: String(entry.leaveRef || entry.leaveRequestId || ''),
            employeeName: String(entry.employeeName || '').trim(),
            employeeId: String(entry.employeeId || '').trim(),
            notificationType: String(entry.notificationType || 'Leave Notification').trim(),
            workflowEvent: String(entry.workflowEvent || '').trim(),
            recipientEmail: String(entry.recipientEmail || '').trim().toLowerCase(),
            recipientName: String(entry.recipientName || '').trim(),
            recipientRole: String(entry.recipientRole || '').trim(),
            subject: String(entry.subject || ''),
            deliveryStatus: entry.deliveryStatus || 'Pending',
            messageId: String(entry.messageId || ''),
            smtpResponse: sanitizeSecretText(entry.smtpResponse || ''),
            failureReason: sanitizeSecretText(entry.failureReason || ''),
            retryStatus: entry.retryStatus || 'None',
            retryCount: Number(entry.retryCount) || 0,
            lastRetryAt: entry.lastRetryAt || null,
            dedupeKey: String(entry.dedupeKey || ''),
            retryPayload: entry.retryPayload || undefined,
            sentAt: entry.deliveryStatus === 'Sent' ? (entry.sentAt || new Date()) : null,
        };
        return await LogModel.create(doc);
    } catch (err) {
        console.error('[EmailLog] Failed to save delivery log:', err?.message || err);
        return null;
    }
}

/**
 * Sends a single diagnostic test email to an Admin-specified recipient address
 * and records the SMTP acceptance outcome in EmailDeliveryLog.
 */
async function sendTestEmail({ recipientEmail, actorUser = null, transporter: injectedTransporter, LogModel } = {}) {
    const cleanTo = String(recipientEmail || '').trim().toLowerCase();
    if (!isValidEmail(cleanTo)) {
        const err = new Error('Please enter a valid recipient email address (placeholder addresses are not allowed).');
        err.statusCode = 400;
        throw err;
    }

    const diag = getEmailEnvironmentDiagnostics();
    const transporter = injectedTransporter !== undefined ? injectedTransporter : getLeaveTransporter();

    const senderAddr = String(process.env.EMAIL_USER || '').trim();
    const fromHeader = senderAddr ? `"Sonashi HRMS" <${senderAddr}>` : '"Sonashi HRMS"';
    const subject = `Sonashi HRMS – SMTP Diagnostic Test Email (${new Date().toISOString().slice(0, 10)})`;
    const html = `
        <div style="font-family: Arial, sans-serif; padding: 24px; max-width: 600px; border: 1px solid #e2e8f0; border-radius: 8px;">
            <h2 style="color: #0284c7; margin-top: 0;">Sonashi HRMS – SMTP Test Email</h2>
            <p>This diagnostic test email confirms that the Sonashi HRMS backend SMTP transport accepted the message for delivery.</p>
            <table style="border-collapse: collapse; font-size: 13px; margin: 16px 0;">
                <tr><td style="padding: 4px 12px 4px 0; color: #64748b;"><strong>Triggered By:</strong></td><td>${String(actorUser?.username || 'Admin')}</td></tr>
                <tr><td style="padding: 4px 12px 4px 0; color: #64748b;"><strong>Recipient:</strong></td><td>${cleanTo}</td></tr>
                <tr><td style="padding: 4px 12px 4px 0; color: #64748b;"><strong>Environment:</strong></td><td>${diag.nodeEnv}</td></tr>
                <tr><td style="padding: 4px 12px 4px 0; color: #64748b;"><strong>Timestamp (UTC):</strong></td><td>${new Date().toISOString()}</td></tr>
            </table>
            <p style="font-size: 12px; color: #64748b;">Note: SMTP acceptance confirms handoff to the mail server; final inbox vs spam placement depends on recipient mail policies.</p>
        </div>
    `;

    if (!transporter) {
        const errMsg = diag.warnings[0] || 'SMTP transporter unavailable or missing credentials';
        await recordEmailDeliveryLog(
            {
                employeeName: actorUser?.username || 'System Diagnostic',
                notificationType: 'Test Email',
                workflowEvent: 'testEmail',
                recipientEmail: cleanTo,
                recipientRole: 'Test',
                subject,
                deliveryStatus: 'Failed',
                failureReason: errMsg,
                retryPayload: { from: fromHeader, subject, html },
            },
            { LogModel }
        );
        return {
            ok: false,
            smtpAccepted: false,
            recipientEmail: cleanTo,
            error: errMsg,
            deliveryNote: 'Message was not sent because SMTP transport is not configured.',
        };
    }

    const mailRes = await sendMailChecked(transporter, {
        from: fromHeader,
        to: cleanTo,
        subject,
        html,
    });

    const sanitizedErr = mailRes.error ? sanitizeSecretText(mailRes.error) : '';
    const logDoc = await recordEmailDeliveryLog(
        {
            employeeName: actorUser?.username || 'System Diagnostic',
            notificationType: 'Test Email',
            workflowEvent: 'testEmail',
            recipientEmail: cleanTo,
            recipientRole: 'Test',
            subject,
            deliveryStatus: mailRes.ok ? 'Sent' : 'Failed',
            messageId: mailRes.messageId || '',
            smtpResponse: mailRes.response || '',
            failureReason: sanitizedErr,
            retryPayload: { from: fromHeader, subject, html },
        },
        { LogModel }
    );

    return {
        ok: mailRes.ok,
        smtpAccepted: mailRes.ok,
        recipientEmail: cleanTo,
        messageId: mailRes.messageId || null,
        accepted: mailRes.accepted || [],
        rejected: mailRes.rejected || [],
        smtpResponse: mailRes.response || '',
        error: sanitizedErr || null,
        code: mailRes.code || null,
        logId: logDoc?._id ? String(logDoc._id) : null,
        deliveryNote: mailRes.ok
            ? 'SMTP server accepted this test email (verified via messageId/accepted response). Confirmed inbox arrival depends on the recipient mail provider (check Inbox and Spam/Junk).'
            : 'SMTP server rejected or failed to accept this test email.',
    };
}

/**
 * Fetches paginated, filterable Email Delivery Logs for Admin visibility.
 */
async function queryEmailDeliveryLogs(filters = {}, options = {}) {
    const LogModel = options.LogModel || EmailDeliveryLog;
    if (!options.LogModel && !isDbConnected()) {
        return { data: [], total: 0, page: 1, limit: 20, totalPages: 1 };
    }

    const page = Math.max(1, parseInt(filters.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(filters.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const query = {};
    if (filters.status && ['Sent', 'Failed', 'Pending'].includes(filters.status)) {
        query.deliveryStatus = filters.status;
    }
    if (filters.notificationType && filters.notificationType !== 'All') {
        query.notificationType = String(filters.notificationType).trim();
    }
    if (filters.recipient && String(filters.recipient).trim()) {
        const esc = String(filters.recipient).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        query.recipientEmail = new RegExp(esc, 'i');
    }
    if (filters.employee && String(filters.employee).trim()) {
        const esc = String(filters.employee).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(esc, 'i');
        query.$or = [{ employeeName: re }, { employeeId: re }, { leaveRef: re }];
    }
    if (filters.startDate || filters.endDate) {
        const range = {};
        if (filters.startDate) {
            const s = new Date(filters.startDate);
            if (!Number.isNaN(s.getTime())) {
                s.setHours(0, 0, 0, 0);
                range.$gte = s;
            }
        }
        if (filters.endDate) {
            const e = new Date(filters.endDate);
            if (!Number.isNaN(e.getTime())) {
                e.setHours(23, 59, 59, 999);
                range.$lte = e;
            }
        }
        if (Object.keys(range).length) {
            query.createdAt = range;
        }
    }

    const [rows, total] = await Promise.all([
        LogModel.find(query)
            .select('-retryPayload.html')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean(),
        LogModel.countDocuments(query),
    ]);

    return {
        data: rows || [],
        total: total || 0,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil((total || 0) / limit)),
    };
}

/**
 * Safely retries a failed EmailDeliveryLog entry without duplicating already-sent emails.
 */
async function retryEmailDeliveryLog(
    logId,
    { actorUser = null, transporter: injectedTransporter, LogModel = EmailDeliveryLog, LeaveRequestModel = LeaveRequest } = {}
) {
    if (!logId) {
        return { ok: false, statusCode: 400, error: 'Log ID is required' };
    }

    const log = await execLeanSafe(LogModel.findById(logId));
    if (!log) {
        return { ok: false, statusCode: 404, error: 'Email delivery log not found' };
    }

    if (log.deliveryStatus === 'Sent' || log.retryStatus === 'Succeeded') {
        return {
            ok: false,
            statusCode: 409,
            skipped: 'already_sent',
            error: 'This notification was already delivered successfully. Duplicate retry prevented.',
        };
    }

    // Cross-log duplicate guard
    if (log.dedupeKey) {
        const alreadySent = await execLeanSafe(
            LogModel.findOne({
                _id: { $ne: log._id },
                dedupeKey: log.dedupeKey,
                deliveryStatus: 'Sent',
            })
        );
        if (alreadySent) {
            await LogModel.findByIdAndUpdate(log._id, {
                $set: {
                    retryStatus: 'Succeeded',
                    deliveryStatus: 'Sent',
                    sentAt: alreadySent.sentAt || new Date(),
                    failureReason: '',
                    lastRetryAt: new Date(),
                    retriedBy: actorUser?._id || actorUser?.id || null,
                },
            });
            return {
                ok: false,
                statusCode: 409,
                skipped: 'duplicate_prevented',
                error: 'A matching notification has already been sent to this recipient. Duplicate retry prevented.',
            };
        }
    }

    // Check workflow currency on linked LeaveRequest (don't resend obsolete pending approval/reminder emails)
    if (log.leaveRequestId && LeaveRequestModel?.findById) {
        const leave = await execLeanSafe(LeaveRequestModel.findById(log.leaveRequestId));
        const pendingOnlyEvents = new Set(['managerApprovalNotification', 'leaveReminderNotification', 'leaveRequestSubmitted']);
        if (leave && pendingOnlyEvents.has(log.workflowEvent) && leave.status && leave.status !== 'Pending') {
            return {
                ok: false,
                statusCode: 409,
                skipped: 'leave_already_finalized',
                error: `Cannot retry pending notification because leave request is already ${leave.status}.`,
            };
        }
    }

    if (!isValidEmail(log.recipientEmail)) {
        return {
            ok: false,
            statusCode: 400,
            error: `Cannot retry: recipient email "${log.recipientEmail || ''}" is invalid.`,
        };
    }

    const transporter = injectedTransporter !== undefined ? injectedTransporter : getLeaveTransporter();
    if (!transporter) {
        const errMsg = 'SMTP transporter unavailable or missing credentials';
        await LogModel.findByIdAndUpdate(log._id, {
            $set: {
                retryStatus: 'Failed',
                failureReason: errMsg,
                lastRetryAt: new Date(),
                retriedBy: actorUser?._id || actorUser?.id || null,
            },
            $inc: { retryCount: 1 },
        });
        return { ok: false, statusCode: 503, error: errMsg };
    }

    const payloadFrom = log.retryPayload?.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
    const payloadSubject = log.retryPayload?.subject || log.subject || `Sonashi HRMS Notification (${log.notificationType})`;
    const payloadHtml = log.retryPayload?.html || `<p>Sonashi HRMS notification for <strong>${log.employeeName || 'Employee'}</strong> (${log.notificationType}).</p>`;

    const mailRes = await sendMailChecked(transporter, {
        from: payloadFrom,
        to: log.recipientEmail,
        subject: payloadSubject,
        html: payloadHtml,
    });

    const now = new Date();
    const sanitizedErr = mailRes.error ? sanitizeSecretText(mailRes.error) : '';

    const updatedLog = await execLeanSafe(
        LogModel.findByIdAndUpdate(
            log._id,
            {
                $set: {
                    deliveryStatus: mailRes.ok ? 'Sent' : 'Failed',
                    retryStatus: mailRes.ok ? 'Succeeded' : 'Failed',
                    messageId: mailRes.ok ? (mailRes.messageId || log.messageId || '') : log.messageId || '',
                    smtpResponse: mailRes.response || '',
                    failureReason: mailRes.ok ? '' : sanitizedErr,
                    lastRetryAt: now,
                    retriedBy: actorUser?._id || actorUser?.id || null,
                    ...(mailRes.ok ? { sentAt: now } : {}),
                },
                $inc: { retryCount: 1 },
            },
            { new: true }
        )
    );

    if (mailRes.ok && log.leaveRequestId && LeaveRequestModel?.findByIdAndUpdate) {
        try {
            const setFields = { 'adminLeaveNotifications.lastError': '' };
            if (log.workflowEvent === 'leaveRequestSubmitted' || log.workflowEvent === 'managerApprovalNotification') {
                setFields['adminLeaveNotifications.submissionEmailSent'] = true;
                setFields['adminLeaveNotifications.submissionEmailSentAt'] = now;
            } else if (log.workflowEvent === 'leaveApprovedNotification') {
                setFields['adminLeaveNotifications.approvalEmailSent'] = true;
                setFields['adminLeaveNotifications.approvalEmailSentAt'] = now;
            } else if (log.workflowEvent === 'leaveRejectedNotification') {
                setFields['adminLeaveNotifications.rejectionEmailSent'] = true;
                setFields['adminLeaveNotifications.rejectionEmailSentAt'] = now;
            }
            await LeaveRequestModel.findByIdAndUpdate(log.leaveRequestId, { $set: setFields });
        } catch (_) { }
    }

    return {
        ok: mailRes.ok,
        statusCode: mailRes.ok ? 200 : 502,
        messageId: mailRes.messageId || null,
        error: sanitizedErr || null,
        log: updatedLog,
    };
}

module.exports = {
    DEFAULT_WORKFLOWS,
    INITIAL_MANAGER_SEED,
    clearEmailSettingsCache,
    setEmailSettingsCacheForTest,
    sanitizeSecretText,
    maskEmailAddress,
    getEmailEnvironmentDiagnostics,
    getEmailSettings,
    updateEmailSettings,
    isWorkflowEnabled,
    getConfiguredManagersSync,
    getConfiguredHrOptions,
    testSmtpConnection,
    recordEmailDeliveryLog,
    sendTestEmail,
    queryEmailDeliveryLogs,
    retryEmailDeliveryLog,
};
