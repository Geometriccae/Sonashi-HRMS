/**
 * Coordinates email dispatches for leave creation and status updates so
 * multi-manager workflow emails, Admin submission emails, partial rejections,
 * and employee confirmations execute sequentially without race conditions
 * or duplicate notifications.
 */

const {
    sendAdminLeaveSubmittedEmail,
    sendAdminLeaveApprovedEmail,
    sendAdminLeaveRejectedEmail,
    sendLeaveApprovalConfirmationToEmployee,
} = require('./adminLeaveEmailService');
const {
    initAndSendLeaveApprovalWorkflow,
    sendAdminHrNotification,
} = require('./leaveApprovalWorkflowService');
const { notifyLeaveStatusChange } = require('./hrNotificationService');
const { getLeaveTransporter } = require('../utils/emailTransporter');

/**
 * Dispatches submission emails for newly created Pending leave requests.
 * Runs the approval workflow first, then triggers Admin-to-Reporting-Manager
 * notification only if that manager was not already notified, preventing
 * concurrent races and duplicate DB updates.
 */
async function dispatchPendingLeaveSubmissionEmails(savedRequest, options = {}) {
    if (!savedRequest || savedRequest.status !== 'Pending') {
        return { skipped: 'not_pending' };
    }

    const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
    const isAdminLeave = Boolean(options.isAdminLeave);
    const submitter = options.submitter || null;
    const io = options.io || null;

    const initWorkflowFn = options.initWorkflowFn || initAndSendLeaveApprovalWorkflow;
    const sendAdminSubmissionFn = options.sendAdminSubmissionFn || sendAdminLeaveSubmittedEmail;
    const sendHrSubmissionFn = options.sendHrSubmissionFn || sendAdminHrNotification;
    const leaveObj = typeof savedRequest.toObject === 'function' ? savedRequest.toObject() : savedRequest;

    let workflowResult = null;
    try {
        workflowResult = await initWorkflowFn(savedRequest, {
            transporter,
            submitter,
            io,
            LeaveRequestModel: options.LeaveRequestModel,
        });
    } catch (err) {
        console.error('[LeaveWorkflow] Approval workflow email error:', err?.message || err);
    }

    let adminResult = null;
    if (isAdminLeave) {
        try {
            adminResult = await sendAdminSubmissionFn(leaveObj, {
                transporter,
                submitter,
                existingRecipients: Array.isArray(workflowResult?.sent) ? workflowResult.sent : [],
                allowAdditionalRecipient: true,
                LeaveRequestModel: options.LeaveRequestModel,
                EmployeeModel: options.EmployeeModel,
                UserModel: options.UserModel,
            });
        } catch (err) {
            console.error('[AdminLeave] Email to manager error:', err?.message || err);
        }
    }

    let hrSubmissionResult = null;
    if (options.includeHrSubmission) {
        const alreadyNotified = [
            ...(Array.isArray(workflowResult?.sent) ? workflowResult.sent : []),
            ...(Array.isArray(adminResult?.sent) ? adminResult.sent : []),
        ];
        const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
        try {
            hrSubmissionResult = await sendHrSubmissionFn({
                leave: leaveObj,
                managerName: savedRequest.reportingManager || 'Assigned Manager',
                action: 'Submitted',
                overallStatus: 'Pending',
                remarks: savedRequest.reason || '',
                transporter,
                sender,
                excludeRecipients: alreadyNotified,
                UserModel: options.UserModel,
                LeaveRequestModel: options.LeaveRequestModel,
            });
        } catch (err) {
            console.error('[LeaveWorkflow] HR submission email error:', err?.message || err);
        }
    }

    return { workflowResult, adminResult, hrSubmissionResult };
}

/**
 * Dispatches emails and socket alerts after PUT /api/leave-requests/:id.
 * - Prevents duplicate employee approval emails on Approved status.
 * - Sends Admin/HR email when one manager records a partial rejection while
 *   overall status remains Pending.
 */
async function dispatchLeaveUpdateEmails(updatedRequest, options = {}) {
    if (!updatedRequest) return { skipped: 'no_leave' };

    const {
        status,
        isAdminLeave = false,
        actorUser = null,
        actorName = '',
        auditRemarks = '',
        singleRejectionRemarks = '',
        wasAlreadyRejected = false,
        partialRejectionManagerName = '',
        partialRejectionRemarks = '',
        io = null,
        sendEmployeeStatusFn = null,
        LeaveRequestModel,
        EmployeeModel,
        UserModel,
    } = options;

    const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
    const sendAdminApprovedFn = options.sendAdminApprovedFn || sendAdminLeaveApprovedEmail;
    const sendAdminRejectedFn = options.sendAdminRejectedFn || sendAdminLeaveRejectedEmail;
    const sendEmployeeApprovalFn = options.sendEmployeeApprovalFn || sendLeaveApprovalConfirmationToEmployee;
    const sendAdminHrFn = options.sendAdminHrFn || sendAdminHrNotification;
    const notifySocketFn = options.notifySocketFn || notifyLeaveStatusChange;

    const leaveObj = typeof updatedRequest.toObject === 'function' ? updatedRequest.toObject() : updatedRequest;
    const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
    const results = {};

    if (status === 'HOD Approved' || status === 'Approved' || status === 'Rejected') {
        let adminApprovedSent = [];
        if (isAdminLeave) {
            if (status === 'Approved') {
                results.adminApproved = await sendAdminApprovedFn(leaveObj, {
                    manager: actorUser,
                    remarks: auditRemarks,
                    transporter,
                    LeaveRequestModel,
                    EmployeeModel,
                    UserModel,
                }).catch((e) => {
                    console.error('[AdminLeave] Approved email error:', e?.message || e);
                    return { error: e?.message || String(e) };
                });
                adminApprovedSent = Array.isArray(results.adminApproved?.sent) ? results.adminApproved.sent : [];
            } else if (status === 'Rejected') {
                results.adminRejected = await sendAdminRejectedFn(leaveObj, {
                    manager: actorUser,
                    remarks: auditRemarks,
                    transporter,
                    LeaveRequestModel,
                    EmployeeModel,
                    UserModel,
                }).catch((e) => {
                    console.error('[AdminLeave] Rejected email error:', e?.message || e);
                    return { error: e?.message || String(e) };
                });
            }
        } else if ((status === 'HOD Approved' || status === 'Rejected') && typeof sendEmployeeStatusFn === 'function') {
            results.employeeStatus = await sendEmployeeStatusFn(updatedRequest, status, transporter)
                .catch((e) => {
                    console.error('[Leave] Employee status email error:', e?.message || e);
                    return { error: e?.message || String(e) };
                });
        }

        // Send final employee approval confirmation ONCE (avoiding duplicate sendLeaveStatusToEmployee)
        if (status === 'Approved') {
            results.employeeConfirmation = await sendEmployeeApprovalFn(leaveObj, {
                manager: actorUser,
                remarks: auditRemarks,
                transporter,
                excludeRecipients: adminApprovedSent,
                LeaveRequestModel,
                EmployeeModel,
                UserModel,
            }).catch((e) => {
                console.error('[Leave] Employee approval confirmation email error:', e?.message || e);
                return { error: e?.message || String(e) };
            });

            const approverName = updatedRequest.approvalDecision?.decidedBy || actorName || actorUser?.username || 'Manager';
            results.adminHr = await sendAdminHrFn({
                leave: leaveObj,
                managerName: approverName,
                action: 'Approved',
                overallStatus: 'Approved',
                remarks: auditRemarks,
                transporter,
                sender,
                UserModel,
                LeaveRequestModel,
            }).catch((e) => {
                console.error('[LeaveWorkflow] HR approval email error:', e?.message || e);
                return { error: e?.message || String(e) };
            });
        }

        if (io) {
            await notifySocketFn(io, updatedRequest, status, actorUser?.role)
                .catch((e) => console.error('[Leave] Status notification error:', e));
        }
    } else if (singleRejectionRemarks && !wasAlreadyRejected) {
        const mgrName = partialRejectionManagerName || actorName || actorUser?.username || 'Manager';
        const remarks = partialRejectionRemarks || singleRejectionRemarks;

        results.partialRejectionHr = await sendAdminHrFn({
            leave: leaveObj,
            managerName: mgrName,
            action: 'Rejected',
            overallStatus: 'Pending',
            remarks,
            transporter,
            sender,
            UserModel,
            LeaveRequestModel,
        }).catch((e) => {
            console.error('[LeaveWorkflow] Partial rejection Admin/HR email error:', e?.message || e);
            return { error: e?.message || String(e) };
        });

        if (io) {
            await notifySocketFn(io, updatedRequest, 'Pending (1 Rejection)', actorUser?.username || actorUser?.role)
                .catch((e) => console.error('[Leave] Status notification error:', e));
        }
    }

    return results;
}

module.exports = {
    dispatchPendingLeaveSubmissionEmails,
    dispatchLeaveUpdateEmails,
};
