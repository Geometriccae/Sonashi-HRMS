const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cron = require('node-cron');

const {
    getConfiguredSmtpCredentials,
    getLeaveTransporter,
    sendMailChecked,
    getBackendBaseUrl,
    getFrontendBaseUrl,
    leaveManagementUrl,
} = require('../utils/emailTransporter');
const {
    resolveManagerRecipient,
    resolveManagerRecipientWithMeta,
    sendAdminLeaveSubmittedEmail,
    checkAndSendPendingLeaveReminders,
    sendLeaveApprovalConfirmationToEmployee,
} = require('./adminLeaveEmailService');
const {
    initAndSendLeaveApprovalWorkflow,
    sendThreeDayPendingReminders,
    resolveAdminHrEmails,
    buildManagerApprovalRequestEmail,
} = require('./leaveApprovalWorkflowService');
const {
    dispatchPendingLeaveSubmissionEmails,
    dispatchLeaveUpdateEmails,
} = require('./leaveEmailCoordinator');
const expiryService = require('./expiryService');

const savedEnv = {
    EMAIL_USER: process.env.EMAIL_USER,
    EMAIL_PASS: process.env.EMAIL_PASS,
    BACKEND_URL: process.env.BACKEND_URL,
    FRONTEND_URL: process.env.FRONTEND_URL,
    HR_EMAIL: process.env.HR_EMAIL,
};

afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

function createStoreModels({ users = [], employees = [], leaves = [] } = {}) {
    const leaveMap = new Map(leaves.map((l) => [String(l._id), JSON.parse(JSON.stringify(l))]));
    const updates = {};

    const wrap = (val) => ({
        lean: async () => val,
        then: (res, rej) => Promise.resolve(val).then(res, rej),
    });

    const LeaveRequestModel = {
        find: (q = {}) => {
            const out = [];
            for (const doc of leaveMap.values()) {
                if (q.status && doc.status !== q.status) continue;
                out.push(doc);
            }
            return wrap(out);
        },
        findByIdAndUpdate: async (id, update) => {
            const sid = String(id);
            updates[sid] = updates[sid] || {};
            const existing = leaveMap.get(sid) || { _id: id };
            const clone = JSON.parse(JSON.stringify(existing));

            const setPath = (obj, dotPath, val) => {
                const parts = dotPath.split('.');
                let cur = obj;
                for (let i = 0; i < parts.length - 1; i += 1) {
                    cur[parts[i]] = cur[parts[i]] || {};
                    cur = cur[parts[i]];
                }
                cur[parts[parts.length - 1]] = val;
            };

            if (update.$set) {
                for (const [k, v] of Object.entries(update.$set)) {
                    updates[sid][k] = v;
                    setPath(clone, k, v);
                }
            }
            if (update.$addToSet) {
                for (const [k, v] of Object.entries(update.$addToSet)) {
                    clone[k] = Array.isArray(clone[k]) ? clone[k] : [];
                    if (!clone[k].includes(v)) clone[k].push(v);
                }
            }
            if (update.$push) {
                for (const [k, v] of Object.entries(update.$push)) {
                    clone[k] = Array.isArray(clone[k]) ? clone[k] : [];
                    clone[k].push(v);
                }
            }
            leaveMap.set(sid, clone);
            return clone;
        },
        _updates: updates,
        _map: leaveMap,
    };

    const EmployeeModel = {
        findOne: (q = {}) => {
            const found = employees.find((e) => {
                if (q.employeeName instanceof RegExp) return q.employeeName.test(e.employeeName);
                if (q.employeeId && e.employeeId === q.employeeId) return true;
                return false;
            }) || null;
            return wrap(found);
        },
        findById: (id) => wrap(employees.find((e) => String(e._id) === String(id)) || null),
    };

    const UserModel = {
        findOne: (q = {}) => {
            const found = users.find((u) => {
                if (q.username instanceof RegExp) return q.username.test(u.username);
                if (q.$or) {
                    return q.$or.some((c) => {
                        if (c.employeeId && String(u.employeeId) === String(c.employeeId)) return true;
                        if (c.username instanceof RegExp && c.username.test(u.username)) return true;
                        if (c.emailId instanceof RegExp && c.emailId.test(u.emailId || '')) return true;
                        return false;
                    });
                }
                return false;
            }) || null;
            return wrap(found);
        },
        findById: (id) => wrap(users.find((u) => String(u._id) === String(id)) || null),
        find: (q = {}) => {
            const found = users.filter((u) => {
                if (q.role?.$in) return q.role.$in.includes(u.role);
                if (q.role) return u.role === q.role;
                return true;
            });
            return wrap(found);
        },
    };

    return { LeaveRequestModel, EmployeeModel, UserModel };
}

describe('Email Notification Fixes & Audit Corrections', () => {
    it('1. SMTP missing credentials -> validates safely, returns null transporter and does not throw', async () => {
        delete process.env.EMAIL_USER;
        delete process.env.EMAIL_PASS;

        const cfg = getConfiguredSmtpCredentials();
        assert.strictEqual(cfg.valid, false);
        assert.strictEqual(cfg.reason, 'missing_credentials');
        assert.strictEqual(getLeaveTransporter(), null);

        const expiryRes = await expiryService.sendExpiryEmail(
            { employeeName: 'Test User', emailId: 'test@example.com' },
            'Passport',
            new Date('2026-12-20'),
            5,
            { transporter: null }
        );
        assert.strictEqual(expiryRes.sent, false);
        assert.ok(expiryRes.error.includes('missing credentials'));
    });

    it('2. SMTP authentication failure (EAUTH 535-5.7.8) -> records lastError, never marks sent, never leaks credentials', async () => {
        process.env.EMAIL_USER = 'sender@sonashi.ae';
        process.env.EMAIL_PASS = 'super-secret-app-pass';
        process.env.BACKEND_URL = 'https://backend.sonashi.in';
        process.env.FRONTEND_URL = 'https://hrms.sonashi.in';

        const authErrTransporter = {
            sendMail: async () => {
                const err = new Error('535-5.7.8 Username and Password not accepted. BadCredentials');
                err.code = 'EAUTH';
                err.responseCode = 535;
                throw err;
            },
        };

        const mailRes = await sendMailChecked(authErrTransporter, {
            from: 'sender@sonashi.ae',
            to: 'test-recipient@sonashi.ae',
            subject: 'Test',
            html: '<p>Test</p>',
        });
        assert.strictEqual(mailRes.ok, false);
        assert.strictEqual(mailRes.responseCode, 535);
        assert.ok(mailRes.error.includes('SMTP authentication failed (535)'));
        assert.ok(!mailRes.error.includes('super-secret-app-pass'));

        const leave = {
            _id: 'leave_auth_fail',
            employeeName: 'Test Emp',
            employeeId: 'ID-T1',
            leaveType: 'Annual Leave',
            startDate: new Date('2026-12-20'),
            endDate: new Date('2026-12-25'),
            leaveDays: 6,
            reason: 'Test',
            status: 'Pending',
            approvalManagers: ['test1@sonashi.ae'],
        };
        const { LeaveRequestModel } = createStoreModels({ leaves: [leave] });

        const wfRes = await initAndSendLeaveApprovalWorkflow(leave, {
            LeaveRequestModel,
            transporter: authErrTransporter,
        });
        assert.strictEqual(wfRes.sent.length, 0);
        assert.deepStrictEqual(wfRes.failed, ['test1@sonashi.ae']);
        assert.strictEqual(LeaveRequestModel._updates.leave_auth_fail['adminLeaveNotifications.submissionEmailSent'], false);
        assert.ok(LeaveRequestModel._updates.leave_auth_fail['adminLeaveNotifications.lastError'].includes('535'));
    });

    it('3. Successful SMTP dispatch -> marks submissionEmailSent true and clears lastError', async () => {
        process.env.BACKEND_URL = 'https://backend.sonashi.in';
        process.env.FRONTEND_URL = 'https://hrms.sonashi.in';

        const sent = [];
        const okTransporter = {
            sendMail: async (opts) => {
                sent.push(opts);
                return { messageId: 'smtp-msg-1', accepted: [opts.to], rejected: [], response: '250 2.0.0 OK' };
            },
        };

        const leave = {
            _id: 'leave_ok',
            employeeName: 'Test Staff',
            employeeId: 'ID-100',
            leaveType: 'Annual Leave',
            startDate: new Date('2026-12-20'),
            endDate: new Date('2026-12-22'),
            leaveDays: 3,
            status: 'Pending',
            approvalManagers: ['approver@sonashi.ae'],
            adminLeaveNotifications: { lastError: 'old error' },
        };
        const { LeaveRequestModel } = createStoreModels({ leaves: [leave] });

        const res = await initAndSendLeaveApprovalWorkflow(leave, {
            LeaveRequestModel,
            transporter: okTransporter,
        });
        assert.deepStrictEqual(res.sent, ['approver@sonashi.ae']);
        assert.strictEqual(LeaveRequestModel._updates.leave_ok['adminLeaveNotifications.submissionEmailSent'], true);
        assert.strictEqual(LeaveRequestModel._updates.leave_ok['adminLeaveNotifications.lastError'], '');
        assert.ok(sent[0].html.includes('https://backend.sonashi.in/api/leave-requests/decision'));
        assert.ok(sent[0].html.includes('https://hrms.sonashi.in/leave-requests'));
    });

    it('4. Duplicate Admin submission prevention -> manager in both approvalManagers and reportingManager emailed once without race', async () => {
        process.env.BACKEND_URL = 'https://backend.sonashi.in';
        process.env.FRONTEND_URL = 'https://hrms.sonashi.in';

        const sent = [];
        const okTransporter = {
            sendMail: async (opts) => {
                sent.push(opts);
                return { messageId: `m_${sent.length}`, accepted: [opts.to], rejected: [] };
            },
        };

        const leave = {
            _id: 'leave_admin_dup',
            employeeName: 'Admin Requester',
            employeeId: 'ID-ADM',
            leaveType: 'Annual Leave',
            startDate: new Date('2026-12-20'),
            endDate: new Date('2026-12-22'),
            leaveDays: 3,
            reason: 'Travel',
            requesterRole: 'admin',
            submittedByUser: 'u_admin',
            reportingManager: 'Mahesh',
            approvalManagers: ['kailash@sonashi.ae', 'mahesh@sonashi.ae'],
            status: 'Pending',
            adminLeaveNotifications: {},
        };

        const { LeaveRequestModel, EmployeeModel, UserModel } = createStoreModels({
            leaves: [leave],
            users: [{ _id: 'u_admin', username: 'Admin Requester', role: 'admin', emailId: 'admin@sonashi.ae' }],
            employees: [{ _id: 'e_mahesh', employeeName: 'Mahesh', emailId: 'mahesh@sonashi.ae' }],
        });

        const res = await dispatchPendingLeaveSubmissionEmails(leave, {
            isAdminLeave: true,
            transporter: okTransporter,
            submitter: { role: 'admin' },
            LeaveRequestModel,
            EmployeeModel,
            UserModel,
        });

        // Kailash and Mahesh get 1 workflow email each; Mahesh does NOT get a duplicate Admin email
        assert.strictEqual(sent.length, 2);
        assert.strictEqual(res.adminResult.skipped, 'already_notified');
        assert.strictEqual(
            LeaveRequestModel._updates.leave_admin_dup['adminLeaveNotifications.submissionEmailRecipient'],
            'kailash@sonashi.ae, mahesh@sonashi.ae'
        );
    });

    it('5. Partial manager rejection notification -> notifies Admin/HR while status remains Pending and avoids duplicate on repeat', async () => {
        process.env.HR_EMAIL = 'hr-test@sonashi.ae';
        const sent = [];
        const okTransporter = {
            sendMail: async (opts) => {
                sent.push(opts);
                return { messageId: `m_${sent.length}`, accepted: [opts.to], rejected: [] };
            },
        };

        const leave = {
            _id: 'leave_partial_rej',
            employeeName: 'Employee Test',
            employeeId: 'ID-099',
            leaveType: 'Annual Leave',
            startDate: new Date('2026-12-20'),
            endDate: new Date('2026-12-24'),
            leaveDays: 5,
            status: 'Pending',
        };
        const { LeaveRequestModel, UserModel } = createStoreModels({
            leaves: [leave],
            users: [{ _id: 'u_hr', username: 'HR Test', role: 'hr', emailId: 'hr2@sonashi.ae' }],
        });

        await dispatchLeaveUpdateEmails(leave, {
            status: 'Pending',
            isAdminLeave: false,
            actorUser: { username: 'Kailash', role: 'admin' },
            singleRejectionRemarks: 'Kailash recorded rejection.',
            wasAlreadyRejected: false,
            partialRejectionManagerName: 'Kailash',
            partialRejectionRemarks: 'Project deadline overlap',
            transporter: okTransporter,
            LeaveRequestModel,
            UserModel,
        });

        assert.strictEqual(sent.length, 2);
        assert.ok(sent.some((m) => m.to === 'hr-test@sonashi.ae'));
        assert.ok(sent.every((m) => m.html.includes('Project deadline overlap') && m.html.includes('Pending')));

        // Repeat rejection while already rejected -> does NOT resend
        await dispatchLeaveUpdateEmails(leave, {
            status: 'Pending',
            isAdminLeave: false,
            actorUser: { username: 'Kailash', role: 'admin' },
            singleRejectionRemarks: 'Kailash recorded rejection.',
            wasAlreadyRejected: true,
            partialRejectionManagerName: 'Kailash',
            partialRejectionRemarks: 'Project deadline overlap',
            transporter: okTransporter,
            LeaveRequestModel,
            UserModel,
        });
        assert.strictEqual(sent.length, 2);
    });

    it('6. Duplicate employee approval prevention -> Approved status sends only 1 confirmation email to employee', async () => {
        process.env.HR_EMAIL = 'hr@sonashi.ae';
        const sent = [];
        let legacyStatusCallCount = 0;
        const okTransporter = {
            sendMail: async (opts) => {
                sent.push(opts);
                return { messageId: `m_${sent.length}`, accepted: [opts.to], rejected: [] };
            },
        };

        const leave = {
            _id: 'leave_emp_once',
            employeeName: 'Sara Ali',
            employeeId: 'ID-222',
            emailId: 'sara@sonashi.ae',
            leaveType: 'Annual Leave',
            startDate: new Date('2026-12-20'),
            endDate: new Date('2026-12-22'),
            leaveDays: 3,
            status: 'Approved',
            employeeApprovalEmailSent: false,
        };
        const { LeaveRequestModel, UserModel, EmployeeModel } = createStoreModels({ leaves: [leave] });

        await dispatchLeaveUpdateEmails(leave, {
            status: 'Approved',
            isAdminLeave: false,
            actorUser: { username: 'Mahesh', role: 'admin' },
            auditRemarks: 'Approved',
            transporter: okTransporter,
            sendEmployeeStatusFn: async () => {
                legacyStatusCallCount += 1;
            },
            LeaveRequestModel,
            EmployeeModel,
            UserModel,
        });

        // sendLeaveStatusToEmployee must NOT fire on Approved; employee receives exactly 1 confirmation email
        assert.strictEqual(legacyStatusCallCount, 0);
        const saraMails = sent.filter((m) => m.to === 'sara@sonashi.ae');
        assert.strictEqual(saraMails.length, 1);

        // Re-running on same approved leave must not resend employee confirmation
        await sendLeaveApprovalConfirmationToEmployee(leave, {
            transporter: okTransporter,
            LeaveRequestModel,
            EmployeeModel,
            UserModel,
        });
        assert.strictEqual(sent.filter((m) => m.to === 'sara@sonashi.ae').length, 1);
    });

    it('7. Pending reminder deduplication -> defers workflow leaves to 3-day cron, deduplicates same-day repeats, stops on decision', async () => {
        const sent = [];
        const okTransporter = {
            sendMail: async (opts) => {
                sent.push(opts);
                return { messageId: `m_${sent.length}`, accepted: [opts.to], rejected: [] };
            },
        };

        const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
        const workflowLeave = {
            _id: 'leave_rem_wf',
            employeeName: 'Rahul',
            employeeId: 'ID-301',
            status: 'Pending',
            appliedOn: fiveDaysAgo,
            managerApprovalResponses: [
                { managerName: 'Kailash', managerEmail: 'kailash@sonashi.ae', action: 'Pending', actionToken: 'tok1' },
                { managerName: 'Mahesh', managerEmail: 'mahesh@sonashi.ae', action: 'Rejected', actionToken: 'tok2' },
            ],
            approvalReminderHistory: [],
        };
        const legacyLeave = {
            _id: 'leave_rem_legacy',
            employeeName: 'Legacy User',
            employeeId: 'ID-302',
            status: 'Pending',
            appliedOn: fiveDaysAgo,
            approvalManagers: ['legacy-mgr@sonashi.ae'],
            approvalReminderSentDays: [],
        };

        const { LeaveRequestModel } = createStoreModels({ leaves: [workflowLeave, legacyLeave] });

        // 09:00 job only touches legacyLeave (not workflowLeave)
        const legacyRes = await checkAndSendPendingLeaveReminders({ LeaveRequestModel, transporter: okTransporter });
        assert.strictEqual(legacyRes.length, 1);
        assert.strictEqual(legacyRes[0].leaveId, 'leave_rem_legacy');
        assert.strictEqual(sent.filter((m) => m.to === 'legacy-mgr@sonashi.ae').length, 1);

        // 09:30 job only reminds Kailash (Mahesh already responded)
        const wfRes1 = await sendThreeDayPendingReminders({ LeaveRequestModel, transporter: okTransporter });
        assert.strictEqual(wfRes1.length, 1);
        assert.deepStrictEqual(wfRes1[0].sent, ['kailash@sonashi.ae']);

        // Running again immediately is throttled & deduplicated
        const wfRes2 = await sendThreeDayPendingReminders({ LeaveRequestModel, transporter: okTransporter });
        assert.strictEqual(wfRes2.length, 0);
        assert.strictEqual(sent.filter((m) => m.to === 'kailash@sonashi.ae').length, 1);

        // Once approved/rejected, reminder stops even without throttle
        const storedWf = LeaveRequestModel._map.get('leave_rem_wf');
        storedWf.status = 'Approved';
        storedWf.lastApprovalReminderAt = null;
        const wfRes3 = await sendThreeDayPendingReminders({ LeaveRequestModel, transporter: okTransporter });
        assert.strictEqual(wfRes3.length, 0);
    });

    it('8. Cron timezone -> uses Asia/Dubai explicitly in expiryService and server.js', () => {
        assert.strictEqual(expiryService.CRON_TIMEZONE, 'Asia/Dubai');

        const originalSchedule = cron.schedule;
        const calls = [];
        cron.schedule = (expr, fn, opts) => {
            calls.push({ expr, opts });
            return { stop: () => {} };
        };
        try {
            expiryService.initExpiryCron(null);
        } finally {
            cron.schedule = originalSchedule;
        }
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].expr, '0 9 * * *');
        assert.deepStrictEqual(calls[0].opts, { timezone: 'Asia/Dubai' });

        const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
        assert.ok(serverSrc.includes("timezone: 'Asia/Dubai'"), 'server.js reminder cron must specify Asia/Dubai timezone');
    });

    it('9. Invalid manager email handling -> rejects malformed/placeholder emails with clear lastError and no fallback invention', async () => {
        const { UserModel, EmployeeModel, LeaveRequestModel } = createStoreModels({
            users: [{ _id: 'u_admin', username: 'Admin', role: 'admin', emailId: 'admin@sonashi.ae' }],
            employees: [{ _id: 'e_badmgr', employeeName: 'Broken Manager', emailId: 'noemail+broken@import.hrms.placeholder' }],
        });

        const leave = {
            _id: 'leave_bad_mgr',
            employeeName: 'Admin',
            requesterRole: 'admin',
            reportingManager: 'Broken Manager',
            status: 'Pending',
            adminLeaveNotifications: {},
        };

        const { recipient, errorReason } = await resolveManagerRecipientWithMeta(leave, { EmployeeModel, UserModel });
        assert.strictEqual(recipient, null);
        assert.ok(errorReason.includes('Broken Manager'));
        assert.strictEqual(await resolveManagerRecipient(leave, { EmployeeModel, UserModel }), null);

        const res = await sendAdminLeaveSubmittedEmail(leave, {
            transporter: { sendMail: async () => { throw new Error('Should not send'); } },
            LeaveRequestModel,
            EmployeeModel,
            UserModel,
        });
        assert.strictEqual(res.skipped, 'no_recipient');
        assert.ok(LeaveRequestModel._updates.leave_bad_mgr['adminLeaveNotifications.lastError'].includes('Broken Manager'));
    });

    it('10. Production URLs & HR_EMAIL -> removes localhost fallback when unset and uses configured env vars when set', async () => {
        delete process.env.BACKEND_URL;
        delete process.env.SERVER_URL;
        delete process.env.FRONTEND_URL;
        delete process.env.CLIENT_URL;
        delete process.env.HR_EMAIL;

        assert.strictEqual(getBackendBaseUrl(), '');
        assert.strictEqual(getFrontendBaseUrl(), '');
        assert.strictEqual(leaveManagementUrl(), '');

        const noUrlMail = buildManagerApprovalRequestEmail({
            leave: { employeeName: 'Emp', employeeId: 'E1', leaveType: 'Annual', startDate: new Date(), endDate: new Date(), leaveDays: 1 },
            manager: { name: 'Kailash', email: 'kailash@sonashi.ae' },
            approveUrl: '',
            rejectUrl: '',
            portalUrl: '',
        });
        assert.ok(!noUrlMail.html.includes('localhost'));

        process.env.BACKEND_URL = 'https://backend.sonashi.in/';
        process.env.FRONTEND_URL = 'https://hrms.sonashi.in/';
        process.env.HR_EMAIL = 'hr@sonashi.ae';
        assert.strictEqual(getBackendBaseUrl(), 'https://backend.sonashi.in');
        assert.strictEqual(leaveManagementUrl(), 'https://hrms.sonashi.in/leave-requests');

        const hrRecipients = await resolveAdminHrEmails({ UserModel: { find: async () => ({ lean: () => [] }) } });
        assert.ok(hrRecipients.includes('hr@sonashi.ae'));
    });
});
