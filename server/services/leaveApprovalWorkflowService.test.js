const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
    DEFAULT_APPROVAL_MANAGERS,
    resolveConfiguredApprovalManagers,
    buildManagerApprovalRequestEmail,
    buildManagerReminderEmail,
    buildEmployeeConfirmationEmail,
    buildAdminHrNotificationEmail,
    initAndSendLeaveApprovalWorkflow,
    handleManagerDecision,
    sendThreeDayPendingReminders
} = require('./leaveApprovalWorkflowService');

describe('Leave Approval Workflow Service', () => {

    function createMockTransporter() {
        const sent = [];
        return {
            sent,
            sendMail: async (opts) => {
                sent.push(opts);
                return { messageId: `msg_${sent.length}` };
            }
        };
    }

    function createMockDb() {
        const leaves = new Map();
        const employees = new Map();
        const users = new Map();

        const LeaveRequestModel = {
            findById: async (id) => leaves.get(String(id)) || null,
            findOne: async (query) => {
                if (query['managerApprovalResponses.actionToken']) {
                    const token = query['managerApprovalResponses.actionToken'];
                    for (const leave of leaves.values()) {
                        if ((leave.managerApprovalResponses || []).some(r => r.actionToken === token)) {
                            return leave;
                        }
                    }
                }
                return null;
            },
            find: async (query) => {
                const results = [];
                for (const leave of leaves.values()) {
                    if (query.status && leave.status !== query.status) continue;
                    results.push(leave);
                }
                return results;
            },
            findByIdAndUpdate: async (id, update, opts) => {
                let leave = leaves.get(String(id));
                if (!leave) return null;
                const cloned = JSON.parse(JSON.stringify(leave));
                if (update.$set) {
                    for (const [k, v] of Object.entries(update.$set)) {
                        if (k.includes('.')) {
                            const [parent, child] = k.split('.');
                            cloned[parent] = cloned[parent] || {};
                            cloned[parent][child] = v;
                        } else {
                            cloned[k] = v;
                        }
                    }
                }
                if (update.$push) {
                    for (const [k, v] of Object.entries(update.$push)) {
                        cloned[k] = cloned[k] || [];
                        cloned[k].push(v);
                    }
                }
                leaves.set(String(id), cloned);
                return cloned;
            }
        };

        const EmployeeModel = {
            findById: async (id) => employees.get(String(id)) || null,
            findOne: async (q) => {
                for (const emp of employees.values()) {
                    if (q.employeeId && emp.employeeId === q.employeeId) return emp;
                    if (q.emailId && emp.emailId === q.emailId) return emp;
                }
                return null;
            }
        };

        const UserModel = {
            findById: async (id) => users.get(String(id)) || null,
            find: async (q) => {
                const results = [];
                for (const u of users.values()) {
                    if (q.role?.$in && q.role.$in.includes(u.role)) results.push(u);
                }
                return {
                    lean: () => results
                };
            }
        };

        return { leaves, employees, users, LeaveRequestModel, EmployeeModel, UserModel };
    }

    it('1. Submission -> dispatches emails to both kailash@sonashi.ae and mahesh@sonashi.ae with complete details', async () => {
        const { leaves, employees, users, LeaveRequestModel, EmployeeModel, UserModel } = createMockDb();
        const transporter = createMockTransporter();

        const leave = {
            _id: 'leave_001',
            employeeName: 'Rahul Sharma',
            employeeId: 'IDMO-123',
            company: 'Sonashi',
            department: 'Marketing',
            leaveType: 'Annual Leave',
            startDate: new Date('2026-12-01'),
            endDate: new Date('2026-12-10'),
            leaveDays: 10,
            reason: 'Visiting family for annual vacation',
            status: 'Pending',
            appliedOn: new Date('2026-11-30')
        };
        leaves.set('leave_001', leave);

        const res = await initAndSendLeaveApprovalWorkflow(leave, {
            LeaveRequestModel,
            transporter,
            backendBaseUrl: 'http://localhost:5000',
            portalUrl: 'http://localhost:3000/leave-requests'
        });

        assert.strictEqual(res.sent.length, 2);
        assert.ok(res.sent.includes('kailash@sonashi.ae'));
        assert.ok(res.sent.includes('mahesh@sonashi.ae'));

        // Check email details
        const email1 = transporter.sent.find(m => m.to === 'kailash@sonashi.ae');
        const email2 = transporter.sent.find(m => m.to === 'mahesh@sonashi.ae');

        assert.ok(email1);
        assert.ok(email2);
        assert.ok(email1.subject.includes('Rahul Sharma'));
        assert.ok(email1.html.includes('Rahul Sharma'));
        assert.ok(email1.html.includes('IDMO-123'));
        assert.ok(email1.html.includes('10 days'));
        assert.ok(email1.html.includes('Visiting family'));
        assert.ok(email1.html.includes('action=approve'));
        assert.ok(email1.html.includes('action=reject'));

        // Check tokens on saved leave
        const updated = leaves.get('leave_001');
        assert.strictEqual(updated.managerApprovalResponses.length, 2);
        assert.strictEqual(updated.managerApprovalResponses[0].action, 'Pending');
        assert.strictEqual(updated.managerApprovalResponses[1].action, 'Pending');
        assert.ok(updated.managerApprovalResponses[0].actionToken);
        assert.ok(updated.managerApprovalResponses[1].actionToken);
    });

    it('2. Approval from ANY ONE manager immediately approves request and closes other manager pending action', async () => {
        const { leaves, employees, users, LeaveRequestModel, EmployeeModel, UserModel } = createMockDb();
        const transporter = createMockTransporter();

        users.set('u_hr', { _id: 'u_hr', emailId: 'hr@sonashi.ae', role: 'hr', username: 'HR Admin' });
        employees.set('emp_1', { _id: 'emp_1', employeeId: 'IDMO-123', emailId: 'rahul@sonashi.ae', employeeName: 'Rahul Sharma' });

        const leave = {
            _id: 'leave_002',
            employeeRecordId: 'emp_1',
            employeeName: 'Rahul Sharma',
            employeeId: 'IDMO-123',
            emailId: 'rahul@sonashi.ae',
            leaveType: 'Annual Leave',
            startDate: new Date('2026-12-01'),
            endDate: new Date('2026-12-10'),
            leaveDays: 10,
            status: 'Pending',
            managerApprovalResponses: [
                { managerEmail: 'kailash@sonashi.ae', managerName: 'Kailash', action: 'Pending', actionToken: 'token_kailash' },
                { managerEmail: 'mahesh@sonashi.ae', managerName: 'Mahesh', action: 'Pending', actionToken: 'token_mahesh' }
            ]
        };
        leaves.set('leave_002', leave);

        // Kailash approves via email token
        const result = await handleManagerDecision({
            token: 'token_kailash',
            action: 'approve',
            remarks: 'Approved for annual leave travel',
            options: { LeaveRequestModel, EmployeeModel, UserModel, transporter }
        });

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.finalStatus, 'Approved');
        assert.strictEqual(result.isFinalDecision, true);

        const updated = leaves.get('leave_002');
        assert.strictEqual(updated.status, 'Approved');
        assert.strictEqual(updated.approvalDecision.finalStatus, 'Approved');
        assert.strictEqual(updated.approvalDecision.decidedBy, 'Kailash');

        // Other manager (Mahesh) action closed to prevent duplicate processing
        const kailashResp = updated.managerApprovalResponses.find(r => r.managerEmail === 'kailash@sonashi.ae');
        const maheshResp = updated.managerApprovalResponses.find(r => r.managerEmail === 'mahesh@sonashi.ae');
        assert.strictEqual(kailashResp.action, 'Approved');
        assert.strictEqual(maheshResp.action, 'Closed');

        // Employee received approval confirmation email
        const empMail = transporter.sent.find(m => m.to === 'rahul@sonashi.ae');
        assert.ok(empMail, 'Employee should receive approval confirmation email');
        assert.ok(empMail.subject.includes('Leave Request Approved'));
        assert.ok(empMail.html.includes('Kailash'));

        // Admin/HR received notification email
        const hrMail = transporter.sent.find(m => m.to === 'hr@sonashi.ae');
        assert.ok(hrMail, 'HR should receive status notification email');
        assert.ok(hrMail.subject.includes('Leave Request Approved'));
    });

    it('3. Duplicate action prevention -> subsequent attempt by second manager returns notice', async () => {
        const { leaves, employees, users, LeaveRequestModel, EmployeeModel, UserModel } = createMockDb();
        const transporter = createMockTransporter();

        const leave = {
            _id: 'leave_003',
            employeeName: 'Rahul Sharma',
            status: 'Approved',
            approvalDecision: {
                finalStatus: 'Approved',
                decidedBy: 'Kailash',
                decidedAt: new Date('2026-11-30')
            },
            managerApprovalResponses: [
                { managerEmail: 'kailash@sonashi.ae', managerName: 'Kailash', action: 'Approved', actionToken: 'token_kailash' },
                { managerEmail: 'mahesh@sonashi.ae', managerName: 'Mahesh', action: 'Closed', actionToken: 'token_mahesh' }
            ]
        };
        leaves.set('leave_003', leave);

        // Mahesh clicks approve on an already approved request
        const res2 = await handleManagerDecision({
            token: 'token_mahesh',
            action: 'approve',
            options: { LeaveRequestModel, EmployeeModel, UserModel, transporter }
        });

        assert.strictEqual(res2.success, false);
        assert.strictEqual(res2.alreadyFinal, true);
        assert.ok(res2.message.includes('already been approved by Kailash'));
    });

    it('4. Rejection logic -> one manager rejects while other is pending keeps overall request Pending', async () => {
        const { leaves, employees, users, LeaveRequestModel, EmployeeModel, UserModel } = createMockDb();
        const transporter = createMockTransporter();
        users.set('u_hr', { _id: 'u_hr', emailId: 'hr@sonashi.ae', role: 'hr' });

        const leave = {
            _id: 'leave_004',
            employeeName: 'Praveen Kumar',
            status: 'Pending',
            managerApprovalResponses: [
                { managerEmail: 'kailash@sonashi.ae', managerName: 'Kailash', action: 'Pending', actionToken: 'token_kailash' },
                { managerEmail: 'mahesh@sonashi.ae', managerName: 'Mahesh', action: 'Pending', actionToken: 'token_mahesh' }
            ]
        };
        leaves.set('leave_004', leave);

        // Kailash rejects
        const res = await handleManagerDecision({
            token: 'token_kailash',
            action: 'reject',
            remarks: 'Critical project release during this week',
            options: { LeaveRequestModel, EmployeeModel, UserModel, transporter }
        });

        assert.strictEqual(res.success, true);
        assert.strictEqual(res.finalStatus, 'Pending', 'Overall status must remain Pending when only one manager has rejected');
        assert.strictEqual(res.isFinalDecision, false);

        const updated = leaves.get('leave_004');
        assert.strictEqual(updated.status, 'Pending');

        const kailashResp = updated.managerApprovalResponses.find(r => r.managerEmail === 'kailash@sonashi.ae');
        const maheshResp = updated.managerApprovalResponses.find(r => r.managerEmail === 'mahesh@sonashi.ae');
        assert.strictEqual(kailashResp.action, 'Rejected');
        assert.strictEqual(kailashResp.remarks, 'Critical project release during this week');
        assert.strictEqual(maheshResp.action, 'Pending', 'Mahesh must still be Pending');

        // Admin/HR is notified that Kailash responded
        const hrMail = transporter.sent.find(m => m.to === 'hr@sonashi.ae');
        assert.ok(hrMail);
        assert.ok(hrMail.subject.includes('Leave Request Pending'));
    });

    it('5. Rejection logic -> if BOTH managers reject, overall status becomes Rejected and employee is notified', async () => {
        const { leaves, employees, users, LeaveRequestModel, EmployeeModel, UserModel } = createMockDb();
        const transporter = createMockTransporter();
        users.set('u_hr', { _id: 'u_hr', emailId: 'hr@sonashi.ae', role: 'hr' });
        employees.set('emp_2', { _id: 'emp_2', emailId: 'praveen@sonashi.ae', employeeName: 'Praveen Kumar' });

        const leave = {
            _id: 'leave_005',
            employeeRecordId: 'emp_2',
            employeeName: 'Praveen Kumar',
            status: 'Pending',
            managerApprovalResponses: [
                { managerEmail: 'kailash@sonashi.ae', managerName: 'Kailash', action: 'Rejected', actionToken: 'token_kailash', remarks: 'Critical release' },
                { managerEmail: 'mahesh@sonashi.ae', managerName: 'Mahesh', action: 'Pending', actionToken: 'token_mahesh' }
            ]
        };
        leaves.set('leave_005', leave);

        // Mahesh also rejects
        const res = await handleManagerDecision({
            token: 'token_mahesh',
            action: 'reject',
            remarks: 'Agreed with Kailash, insufficient staff coverage',
            options: { LeaveRequestModel, EmployeeModel, UserModel, transporter }
        });

        assert.strictEqual(res.success, true);
        assert.strictEqual(res.finalStatus, 'Rejected');
        assert.strictEqual(res.isFinalDecision, true);

        const updated = leaves.get('leave_005');
        assert.strictEqual(updated.status, 'Rejected');
        assert.strictEqual(updated.approvalDecision.finalStatus, 'Rejected');

        // Employee received rejection email (and NO approval confirmation email)
        const empMail = transporter.sent.find(m => m.to === 'praveen@sonashi.ae');
        assert.ok(empMail);
        assert.ok(empMail.subject.includes('Leave Request Rejected'));
        assert.ok(!empMail.subject.includes('Approved'), 'Rejected request must not trigger an approval confirmation email');
    });

    it('5b. Mahesh approves a different leave request -> default hr@sonashi.ae receives HR notification with full details', async () => {
        const { leaves, employees, users, LeaveRequestModel, EmployeeModel, UserModel } = createMockDb();
        const transporter = createMockTransporter();
        employees.set('emp_3', { _id: 'emp_3', employeeId: 'IDMO-456', emailId: 'sara@sonashi.ae', employeeName: 'Sara Ali' });

        const leave = {
            _id: 'leave_005b',
            employeeRecordId: 'emp_3',
            employeeId: 'IDMO-456',
            employeeName: 'Sara Ali',
            leaveType: 'Sick Leave',
            startDate: new Date('2026-12-15'),
            endDate: new Date('2026-12-16'),
            leaveDays: 2,
            reason: 'Medical checkup',
            status: 'Pending',
            managerApprovalResponses: [
                { managerEmail: 'kailash@sonashi.ae', managerName: 'Kailash', action: 'Pending', actionToken: 'tok_k_5b' },
                { managerEmail: 'mahesh@sonashi.ae', managerName: 'Mahesh', action: 'Pending', actionToken: 'tok_m_5b' }
            ]
        };
        leaves.set('leave_005b', leave);

        const res = await handleManagerDecision({
            token: 'tok_m_5b',
            action: 'approve',
            remarks: 'Get well soon',
            options: { LeaveRequestModel, EmployeeModel, UserModel, transporter }
        });

        assert.strictEqual(res.success, true);
        assert.strictEqual(res.finalStatus, 'Approved');

        const hrMail = transporter.sent.find(m => m.to === 'hr@sonashi.ae');
        assert.ok(hrMail, 'Default hr@sonashi.ae must receive HR notification');
        assert.ok(hrMail.html.includes('Sara Ali'));
        assert.ok(hrMail.html.includes('IDMO-456'));
        assert.ok(hrMail.html.includes('Mahesh'));
        assert.ok(hrMail.html.includes('2 days'));
        assert.ok(hrMail.html.includes('HR verification and review'));
    });

    it('6. 3-Day Auto-Reminders -> sent ONLY to managers who have not responded', async () => {
        const { leaves, employees, users, LeaveRequestModel, EmployeeModel, UserModel } = createMockDb();
        const transporter = createMockTransporter();

        const fourDaysAgo = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);

        // Leave 1: Both pending -> both receive reminder
        leaves.set('leave_rem_1', {
            _id: 'leave_rem_1',
            employeeName: 'Staff Member 1',
            status: 'Pending',
            appliedOn: fourDaysAgo,
            managerApprovalResponses: [
                { managerEmail: 'kailash@sonashi.ae', managerName: 'Kailash', action: 'Pending', actionToken: 'tok1' },
                { managerEmail: 'mahesh@sonashi.ae', managerName: 'Mahesh', action: 'Pending', actionToken: 'tok2' }
            ]
        });

        // Leave 2: Kailash already rejected -> ONLY Mahesh receives reminder
        leaves.set('leave_rem_2', {
            _id: 'leave_rem_2',
            employeeName: 'Staff Member 2',
            status: 'Pending',
            appliedOn: fourDaysAgo,
            managerApprovalResponses: [
                { managerEmail: 'kailash@sonashi.ae', managerName: 'Kailash', action: 'Rejected', actionToken: 'tok3' },
                { managerEmail: 'mahesh@sonashi.ae', managerName: 'Mahesh', action: 'Pending', actionToken: 'tok4' }
            ]
        });

        // Leave 3: Already approved -> NO reminders
        leaves.set('leave_rem_3', {
            _id: 'leave_rem_3',
            employeeName: 'Staff Member 3',
            status: 'Approved',
            appliedOn: fourDaysAgo,
            managerApprovalResponses: [
                { managerEmail: 'kailash@sonashi.ae', managerName: 'Kailash', action: 'Approved', actionToken: 'tok5' },
                { managerEmail: 'mahesh@sonashi.ae', managerName: 'Mahesh', action: 'Closed', actionToken: 'tok6' }
            ]
        });

        const results = await sendThreeDayPendingReminders({
            LeaveRequestModel,
            transporter,
            backendBaseUrl: 'http://localhost:5000',
            portalUrl: 'http://localhost:3000/leave-requests'
        });

        assert.strictEqual(results.length, 2);

        // For leave 1, both received
        const r1 = results.find(r => r.leaveId === 'leave_rem_1');
        assert.deepStrictEqual(r1.sent.sort(), ['kailash@sonashi.ae', 'mahesh@sonashi.ae'].sort());

        // For leave 2, ONLY Mahesh received
        const r2 = results.find(r => r.leaveId === 'leave_rem_2');
        assert.deepStrictEqual(r2.sent, ['mahesh@sonashi.ae']);

        // Check reminder email content
        const remMail = transporter.sent.find(m => m.subject.includes('Reminder (4 Days): Pending Leave Approval for Staff Member 2'));
        assert.ok(remMail);
        assert.strictEqual(remMail.to, 'mahesh@sonashi.ae');
    });

});

