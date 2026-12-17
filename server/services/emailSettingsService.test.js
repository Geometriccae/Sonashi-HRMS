const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const {
    getEmailEnvironmentDiagnostics,
    getEmailSettings,
    updateEmailSettings,
    isWorkflowEnabled,
    testSmtpConnection,
    sendTestEmail,
    queryEmailDeliveryLogs,
    retryEmailDeliveryLog,
    sanitizeSecretText,
    setEmailSettingsCacheForTest,
    clearEmailSettingsCache,
} = require('./emailSettingsService');
const { requireAdmin } = require('../routes/emailSettingsRoutes');
const { dispatchPendingLeaveSubmissionEmails } = require('./leaveEmailCoordinator');

function makeEnvGuard() {
    const saved = {
        EMAIL_USER: process.env.EMAIL_USER,
        EMAIL_PASS: process.env.EMAIL_PASS,
        BACKEND_URL: process.env.BACKEND_URL,
        FRONTEND_URL: process.env.FRONTEND_URL,
        HR_EMAIL: process.env.HR_EMAIL,
        NODE_ENV: process.env.NODE_ENV,
    };
    return () => {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        clearEmailSettingsCache();
    };
}

function makeInMemorySettingsModel(initialDoc = null) {
    let stored = initialDoc ? { ...initialDoc } : null;
    return {
        findOne: () => ({
            lean: async () => (stored ? { ...stored } : null),
        }),
        create: async (doc) => {
            stored = { _id: new mongoose.Types.ObjectId(), ...doc };
            return { toObject: () => ({ ...stored }), ...stored };
        },
        findOneAndUpdate: async (_filter, update) => {
            stored = { ...(stored || { _id: new mongoose.Types.ObjectId(), key: 'default' }), ...(update.$set || {}) };
            return { ...stored };
        },
    };
}

function makeInMemoryLogModel(seedLogs = []) {
    const logs = seedLogs.map((l) => ({ ...l }));
    function makeQuery(list) {
        let result = list.map((d) => ({ ...d }));
        const q = {
            select: () => q,
            sort: (s) => {
                if (s && s.createdAt === -1) {
                    result.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
                }
                return q;
            },
            skip: (n) => {
                result = result.slice(n);
                return q;
            },
            limit: (n) => {
                result = result.slice(0, n);
                return q;
            },
            lean: async () => result,
        };
        return q;
    }
    function matchesFilter(doc, filter = {}) {
        for (const [k, v] of Object.entries(filter)) {
            if (k === '$or') {
                const ok = v.some((sub) => matchesFilter(doc, sub));
                if (!ok) return false;
            } else if (k === 'createdAt' && typeof v === 'object') {
                const dt = new Date(doc.createdAt || 0);
                if (v.$gte && dt < v.$gte) return false;
                if (v.$lte && dt > v.$lte) return false;
            } else if (v && typeof v === 'object' && v.$ne !== undefined) {
                if (String(doc[k]) === String(v.$ne)) return false;
            } else if (v instanceof RegExp) {
                if (!v.test(String(doc[k] || ''))) return false;
            } else if (String(doc[k] || '') !== String(v)) {
                return false;
            }
        }
        return true;
    }
    return {
        _logs: logs,
        create: async (doc) => {
            const created = {
                _id: new mongoose.Types.ObjectId(),
                createdAt: new Date(),
                ...doc,
            };
            logs.push(created);
            return created;
        },
        findById: (id) => ({
            lean: async () => {
                const found = logs.find((l) => String(l._id) === String(id));
                return found ? { ...found } : null;
            },
        }),
        findOne: (filter) => ({
            lean: async () => {
                const found = logs.find((l) => matchesFilter(l, filter));
                return found ? { ...found } : null;
            },
        }),
        find: (filter) => makeQuery(logs.filter((l) => matchesFilter(l, filter))),
        countDocuments: async (filter) => logs.filter((l) => matchesFilter(l, filter)).length,
        findByIdAndUpdate: async (id, update) => {
            const idx = logs.findIndex((l) => String(l._id) === String(id));
            if (idx < 0) return null;
            if (update.$set) Object.assign(logs[idx], update.$set);
            if (update.$inc) {
                for (const [k, v] of Object.entries(update.$inc)) {
                    logs[idx][k] = (Number(logs[idx][k]) || 0) + v;
                }
            }
            return { ...logs[idx] };
        },
    };
}

test('Email Settings & Notification Diagnostics Suite', async (t) => {
    await t.test('1. Manager email config -> add, edit, toggle active, and reject invalid/duplicate emails', async () => {
        const restoreEnv = makeEnvGuard();
        try {
            const SettingsModel = makeInMemorySettingsModel({
                key: 'default',
                managers: [
                    { managerName: 'Kailash', email: 'kailash@sonashi.ae', active: true },
                    { managerName: 'Mahesh', email: 'mahesh@sonashi.ae', active: true },
                ],
                additionalHrEmails: [],
                hrOverrideEnabled: false,
                hrOverrideEmail: '',
            });

            // Reject invalid / placeholder emails
            await assert.rejects(
                () => updateEmailSettings({ managers: [{ managerName: 'Bad', email: 'placeholder@example.com' }] }, null, { SettingsModel }),
                /Invalid manager email address/
            );

            // Reject duplicate email entries
            await assert.rejects(
                () =>
                    updateEmailSettings(
                        {
                            managers: [
                                { managerName: 'M1', email: 'dup@sonashi.ae' },
                                { managerName: 'M2', email: 'dup@sonashi.ae' },
                            ],
                        },
                        null,
                        { SettingsModel }
                    ),
                /Duplicate manager email address/
            );

            // Valid update: deactivate Mahesh and add third manager mapped cleanly
            const updated = await updateEmailSettings(
                {
                    managers: [
                        { managerName: 'Kailash', email: 'kailash@sonashi.ae', active: true, employeeCode: 'EMP01' },
                        { managerName: 'Mahesh', email: 'mahesh@sonashi.ae', active: false },
                        { managerName: 'Tariq', email: 'tariq@sonashi.ae', active: true, department: 'Operations' },
                    ],
                },
                { username: 'admin' },
                { SettingsModel }
            );

            assert.equal(updated.managers.length, 3);
            assert.equal(updated.managers[1].active, false);
            assert.equal(updated.managers[2].email, 'tariq@sonashi.ae');
        } finally {
            restoreEnv();
        }
    });

    await t.test('2. HR email configuration -> preserves HR_EMAIL, manages additional HR emails, validates override', async () => {
        const restoreEnv = makeEnvGuard();
        try {
            process.env.HR_EMAIL = 'hr@sonashi.ae';
            const SettingsModel = makeInMemorySettingsModel({
                key: 'default',
                managers: [],
                additionalHrEmails: [],
                hrOverrideEnabled: false,
                hrOverrideEmail: '',
            });

            await assert.rejects(
                () => updateEmailSettings({ hrOverrideEnabled: true, hrOverrideEmail: 'bad-email' }, null, { SettingsModel }),
                /Invalid HR override email address/
            );

            const updated = await updateEmailSettings(
                {
                    additionalHrEmails: [{ email: 'melvin.hr@sonashi.ae', label: 'Melvin Backup', active: true }],
                    hrOverrideEnabled: false,
                },
                { username: 'admin' },
                { SettingsModel }
            );

            assert.equal(updated.additionalHrEmails.length, 1);
            assert.equal(updated.additionalHrEmails[0].email, 'melvin.hr@sonashi.ae');

            const fetched = await getEmailSettings({ SettingsModel, forceFresh: true });
            assert.equal(fetched.envHrEmail, 'hr@sonashi.ae');
        } finally {
            restoreEnv();
        }
    });

    await t.test('3. Notification workflow toggles -> disable/enable events without disturbing approval rules', async () => {
        const restoreEnv = makeEnvGuard();
        try {
            const SettingsModel = makeInMemorySettingsModel({
                key: 'default',
                managers: [{ managerName: 'Kailash', email: 'kailash@sonashi.ae', active: true }],
                workflows: {
                    leaveRequestSubmitted: true,
                    managerApprovalNotification: true,
                    hrLeaveRequestNotification: false,
                    leaveApprovedNotification: true,
                    leaveRejectedNotification: true,
                    leaveReminderNotification: false,
                },
            });

            assert.equal(await isWorkflowEnabled('managerApprovalNotification', { SettingsModel, forceFresh: true }), true);
            assert.equal(await isWorkflowEnabled('hrLeaveRequestNotification', { SettingsModel }), false);
            assert.equal(await isWorkflowEnabled('leaveReminderNotification', { SettingsModel }), false);

            await updateEmailSettings(
                {
                    workflows: {
                        hrLeaveRequestNotification: true,
                        leaveReminderNotification: true,
                    },
                },
                null,
                { SettingsModel }
            );
            assert.equal(await isWorkflowEnabled('hrLeaveRequestNotification', { SettingsModel, forceFresh: true }), true);
        } finally {
            restoreEnv();
        }
    });

    await t.test('4. SMTP connection diagnostics -> handles missing creds & sanitizes EAUTH 535 without exposing passwords', async () => {
        const restoreEnv = makeEnvGuard();
        try {
            process.env.EMAIL_USER = 'hrms@sonashi.ae';
            process.env.EMAIL_PASS = 'super-secret-app-password-999';
            process.env.BACKEND_URL = 'https://backend.sonashi.in';
            process.env.FRONTEND_URL = 'https://hrms.sonashi.in';
            process.env.HR_EMAIL = 'hr@sonashi.ae';

            const diag = getEmailEnvironmentDiagnostics();
            assert.equal(diag.smtpConfigured, true);
            assert.equal(diag.emailPass.set, true);
            assert.equal(JSON.stringify(diag).includes('super-secret-app-password-999'), false);
            assert.equal(diag.backendUrl.isLocalhost, false);
            assert.equal(diag.frontendUrl.isLocalhost, false);

            // EAUTH 535 verify failure sanitizes secret text
            const authFailRes = await testSmtpConnection({
                transporter: {
                    verify: async () => {
                        const err = new Error('535-5.7.8 Username and Password not accepted for super-secret-app-password-999');
                        err.code = 'EAUTH';
                        err.responseCode = 535;
                        throw err;
                    },
                },
            });
            assert.equal(authFailRes.ok, false);
            assert.equal(authFailRes.code, 'EAUTH');
            assert.equal(authFailRes.error.includes('super-secret-app-password-999'), false);
            assert.match(authFailRes.diagnosticHint, /Gmail App Password/);

            // Missing credentials returns clean warning
            delete process.env.EMAIL_USER;
            delete process.env.EMAIL_PASS;
            const missingRes = await testSmtpConnection({ transporter: null });
            assert.equal(missingRes.ok, false);
            assert.equal(missingRes.code, 'MISSING_CREDENTIALS');
        } finally {
            restoreEnv();
        }
    });

    await t.test('5. Send test email -> records SMTP acceptance/messageId vs inbox delivery & logs failures', async () => {
        const restoreEnv = makeEnvGuard();
        try {
            process.env.EMAIL_USER = 'sender@sonashi.ae';
            process.env.EMAIL_PASS = 'valid-app-pass-16ch';
            const LogModel = makeInMemoryLogModel();

            // Success path
            const okRes = await sendTestEmail({
                recipientEmail: 'qa-check@sonashi.ae',
                actorUser: { username: 'admin' },
                LogModel,
                transporter: {
                    sendMail: async () => ({
                        messageId: '<msg-test-001@gmail.com>',
                        accepted: ['qa-check@sonashi.ae'],
                        rejected: [],
                        response: '250 2.0.0 OK',
                    }),
                },
            });
            assert.equal(okRes.ok, true);
            assert.equal(okRes.smtpAccepted, true);
            assert.equal(okRes.messageId, '<msg-test-001@gmail.com>');
            assert.match(okRes.deliveryNote, /SMTP server accepted/i);
            assert.match(okRes.deliveryNote, /Inbox and Spam\/Junk/i);
            assert.equal(LogModel._logs.length, 1);
            assert.equal(LogModel._logs[0].deliveryStatus, 'Sent');

            // Failure path (SMTP rejects — must log Failed, NOT Sent)
            const failRes = await sendTestEmail({
                recipientEmail: 'qa-fail@sonashi.ae',
                actorUser: { username: 'admin' },
                LogModel,
                transporter: {
                    sendMail: async () => {
                        const err = new Error('535-5.7.8 BadCredentials valid-app-pass-16ch');
                        err.code = 'EAUTH';
                        throw err;
                    },
                },
            });
            assert.equal(failRes.ok, false);
            assert.equal(failRes.smtpAccepted, false);
            assert.equal(failRes.error.includes('valid-app-pass-16ch'), false);
            assert.equal(LogModel._logs.length, 2);
            assert.equal(LogModel._logs[1].deliveryStatus, 'Failed');
            assert.equal(LogModel._logs[1].sentAt, null);
        } finally {
            restoreEnv();
        }
    });

    await t.test('6. Delivery log filtering & safe retry -> blocks duplicates/finalized leaves, retries failures safely', async () => {
        const restoreEnv = makeEnvGuard();
        try {
            process.env.EMAIL_USER = 'sender@sonashi.ae';
            process.env.EMAIL_PASS = 'valid-app-pass-16ch';
            const leaveIdPending = new mongoose.Types.ObjectId();
            const leaveIdApproved = new mongoose.Types.ObjectId();

            const alreadySentId = new mongoose.Types.ObjectId();
            const failPendingId = new mongoose.Types.ObjectId();
            const failApprovedId = new mongoose.Types.ObjectId();

            const LogModel = makeInMemoryLogModel([
                {
                    _id: alreadySentId,
                    leaveRequestId: leaveIdPending,
                    employeeName: 'Alice',
                    notificationType: 'Manager Approval Notification',
                    workflowEvent: 'managerApprovalNotification',
                    recipientEmail: 'kailash@sonashi.ae',
                    deliveryStatus: 'Sent',
                    sentAt: new Date('2026-12-01T10:00:00Z'),
                    createdAt: new Date('2026-12-01T10:00:00Z'),
                },
                {
                    _id: failPendingId,
                    leaveRequestId: leaveIdPending,
                    employeeName: 'Bob',
                    notificationType: 'Manager Approval Notification',
                    workflowEvent: 'managerApprovalNotification',
                    recipientEmail: 'mahesh@sonashi.ae',
                    deliveryStatus: 'Failed',
                    failureReason: 'SMTP timeout',
                    dedupeKey: `wf_${leaveIdPending}_mahesh@sonashi.ae`,
                    retryPayload: { subject: 'Approval Req', html: '<p>Approve</p>' },
                    createdAt: new Date('2026-12-02T10:00:00Z'),
                },
                {
                    _id: failApprovedId,
                    leaveRequestId: leaveIdApproved,
                    employeeName: 'Charlie',
                    notificationType: 'Manager Approval Notification',
                    workflowEvent: 'managerApprovalNotification',
                    recipientEmail: 'mahesh@sonashi.ae',
                    deliveryStatus: 'Failed',
                    failureReason: 'Old failure',
                    createdAt: new Date('2026-12-03T10:00:00Z'),
                },
            ]);

            const LeaveRequestModel = {
                findById: (id) => ({
                    lean: async () => {
                        if (String(id) === String(leaveIdPending)) return { _id: id, status: 'Pending' };
                        if (String(id) === String(leaveIdApproved)) return { _id: id, status: 'Approved' };
                        return null;
                    },
                }),
            };

            // Filter by status = Failed
            const filtered = await queryEmailDeliveryLogs({ status: 'Failed' }, { LogModel });
            assert.equal(filtered.total, 2);

            // Prevent retry on already Sent
            const dupAttempt = await retryEmailDeliveryLog(alreadySentId, { LogModel, LeaveRequestModel });
            assert.equal(dupAttempt.ok, false);
            assert.equal(dupAttempt.skipped, 'already_sent');

            // Prevent retry on finalized leave pending notification
            const finalizedAttempt = await retryEmailDeliveryLog(failApprovedId, { LogModel, LeaveRequestModel });
            assert.equal(finalizedAttempt.ok, false);
            assert.equal(finalizedAttempt.skipped, 'leave_already_finalized');

            // Retry failed pending notification succeeds
            let sentCount = 0;
            const retryOk = await retryEmailDeliveryLog(failPendingId, {
                actorUser: { id: 'admin1' },
                LogModel,
                LeaveRequestModel,
                transporter: {
                    sendMail: async () => {
                        sentCount += 1;
                        return { messageId: '<retry-ok@gmail.com>', response: '250 OK' };
                    },
                },
            });
            assert.equal(retryOk.ok, true);
            assert.equal(sentCount, 1);
            assert.equal(retryOk.log.deliveryStatus, 'Sent');
            assert.equal(retryOk.log.retryStatus, 'Succeeded');
            assert.equal(retryOk.log.failureReason, '');

            // Retrying a second time is blocked because status is now Sent
            const secondRetry = await retryEmailDeliveryLog(failPendingId, { LogModel, LeaveRequestModel });
            assert.equal(secondRetry.ok, false);
            assert.equal(secondRetry.skipped, 'already_sent');
            assert.equal(sentCount, 1);
        } finally {
            restoreEnv();
        }
    });

    await t.test('7. Leave submission coordinator -> sends to active managers & HR when includeHrSubmission is set', async () => {
        const restoreEnv = makeEnvGuard();
        try {
            process.env.EMAIL_USER = 'sender@sonashi.ae';
            process.env.EMAIL_PASS = 'valid-app-pass-16ch';
            process.env.HR_EMAIL = 'hr@sonashi.ae';

            setEmailSettingsCacheForTest({
                key: 'default',
                managers: [
                    { managerName: 'Kailash', email: 'kailash@sonashi.ae', active: true },
                    { managerName: 'Mahesh', email: 'mahesh@sonashi.ae', active: false },
                ],
                additionalHrEmails: [{ email: 'melvin@sonashi.ae', active: true }],
                hrOverrideEnabled: false,
                workflows: {
                    leaveRequestSubmitted: true,
                    managerApprovalNotification: true,
                    hrLeaveRequestNotification: true,
                    leaveApprovedNotification: true,
                    leaveRejectedNotification: true,
                    leaveReminderNotification: true,
                },
            });

            const sentTo = [];
            const mockLeave = {
                _id: 'leave_sub_hr_1',
                status: 'Pending',
                employeeName: 'Zafar Test',
                employeeId: 'ID-77',
                leaveType: 'Annual',
                startDate: new Date('2026-12-20'),
                endDate: new Date('2026-12-25'),
                days: 6,
                reason: 'Family travel',
                approvalManagers: ['Kailash', 'Mahesh'],
                managerResponses: [],
                save: async function () { return this; },
            };

            const res = await dispatchPendingLeaveSubmissionEmails(mockLeave, {
                isAdminLeave: false,
                includeHrSubmission: true,
                LeaveRequestModel: { findByIdAndUpdate: async () => mockLeave },
                UserModel: { find: async () => [] },
                transporter: {
                    sendMail: async (opts) => {
                        sentTo.push({ to: opts.to, subject: opts.subject });
                        return { messageId: `<${sentTo.length}@sonashi>`, response: '250 OK' };
                    },
                },
            });

            // Active manager kailash + HR recipients (hr@sonashi.ae, melvin@sonashi.ae); inactive Mahesh skipped
            assert.equal(res.workflowResult.sent.includes('kailash@sonashi.ae'), true);
            assert.equal(res.workflowResult.sent.includes('mahesh@sonashi.ae'), false);
            assert.equal(sentTo.some((m) => m.to === 'hr@sonashi.ae'), true);
            assert.equal(sentTo.some((m) => m.to === 'melvin@sonashi.ae'), true);
        } finally {
            restoreEnv();
        }
    });

    await t.test('8. Admin authorization middleware -> allows admin and blocks hr/hod/viewer/employee with 403', async () => {
        for (const role of ['hr', 'hod', 'viewer', 'employee', '']) {
            let statusCode = null;
            let body = null;
            let nextCalled = false;
            requireAdmin(
                { user: { role } },
                {
                    status: (s) => ({
                        json: (b) => {
                            statusCode = s;
                            body = b;
                        },
                    }),
                },
                () => {
                    nextCalled = true;
                }
            );
            assert.equal(nextCalled, false);
            assert.equal(statusCode, 403);
            assert.match(body.message, /Only Admins/i);
        }

        let adminNext = false;
        requireAdmin({ user: { role: 'Admin' } }, { status: () => ({ json: () => {} }) }, () => {
            adminNext = true;
        });
        assert.equal(adminNext, true);
    });

    await t.test('9. Secret sanitization helper strips passwords and tokens safely', () => {
        const restoreEnv = makeEnvGuard();
        try {
            process.env.EMAIL_PASS = 'mySecretPass!123';
            const cleaned = sanitizeSecretText('Auth failed using mySecretPass!123 on SMTP');
            assert.equal(cleaned.includes('mySecretPass!123'), false);
            assert.equal(cleaned.includes('[REDACTED]'), true);
        } finally {
            restoreEnv();
        }
    });

    await t.test('10. UI-configurable backendUrl, frontendUrl, and hrEmail -> resolves without env vars and clears warnings', async () => {
        const restoreEnv = makeEnvGuard();
        try {
            delete process.env.BACKEND_URL;
            delete process.env.FRONTEND_URL;
            delete process.env.HR_EMAIL;
            process.env.EMAIL_USER = 'sender@sonashi.ae';
            process.env.EMAIL_PASS = 'valid-app-pass-16ch';

            const SettingsModel = makeInMemorySettingsModel({
                key: 'default',
                managers: [],
                additionalHrEmails: [],
            });

            await assert.rejects(
                () => updateEmailSettings({ backendUrl: 'not-a-url' }, null, { SettingsModel }),
                /Invalid Backend URL/i
            );
            await assert.rejects(
                () => updateEmailSettings({ hrEmail: 'bad-email' }, null, { SettingsModel }),
                /Invalid primary HR email/i
            );

            const updated = await updateEmailSettings(
                {
                    backendUrl: 'https://backend.sonashi.in/',
                    frontendUrl: 'https://hrms.sonashi.in/',
                    hrEmail: 'people-ops@sonashi.ae',
                },
                null,
                { SettingsModel }
            );

            assert.equal(updated.backendUrl, 'https://backend.sonashi.in');
            assert.equal(updated.frontendUrl, 'https://hrms.sonashi.in');
            assert.equal(updated.hrEmail, 'people-ops@sonashi.ae');

            const { getBackendBaseUrl, getFrontendBaseUrl } = require('../utils/emailTransporter');
            assert.equal(getBackendBaseUrl(), 'https://backend.sonashi.in');
            assert.equal(getFrontendBaseUrl(), 'https://hrms.sonashi.in');

            const diag = getEmailEnvironmentDiagnostics(updated);
            assert.equal(diag.backendUrl.set, true);
            assert.equal(diag.backendUrl.source, 'ui');
            assert.equal(diag.frontendUrl.set, true);
            assert.equal(diag.frontendUrl.source, 'ui');
            assert.equal(diag.hrEmail.effectiveDefault, 'people-ops@sonashi.ae');
            assert.equal(diag.hrEmail.source, 'ui');
            assert.equal(diag.warnings.length, 0);
        } finally {
            clearEmailSettingsCache();
            restoreEnv();
        }
    });
});
