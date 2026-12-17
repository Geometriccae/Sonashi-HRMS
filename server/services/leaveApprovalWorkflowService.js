/**
 * Leave Approval Workflow Service for Sonashi HRMS.
 *
 * Implements the multi-manager approval notification workflow:
 *  1. When an employee submits a leave request, sends email notifications to both approval managers
 *     (kailash@sonashi.ae and mahesh@sonashi.ae) with details and one-click action buttons.
 *  2. Approval from ANY ONE manager immediately finalizes approval.
 *  3. Once approved, the other manager's pending action is closed and duplicate processing is prevented.
 *  4. If one manager rejects while the other is pending, the overall request remains Pending.
 *     If both managers reject, the overall request becomes Rejected.
 *  5. Admin and HR are notified whenever a manager responds and when final status changes.
 *  6. Confirmation emails are sent to the employee on approval/rejection.
 *  7. Automated reminders are sent after 3 days ONLY to managers who have not responded.
 *  8. Reuses existing Nodemailer Gmail SMTP credentials from environment variables.
 */

const crypto = require('crypto');
const LeaveRequest = require('../models/LeaveRequest');
const Employee = require('../models/Employee');
const User = require('../models/User');
const {
    isValidEmail,
    getLeaveTransporter,
    sendMailChecked,
    getBackendBaseUrl,
    getFrontendBaseUrl,
    leaveManagementUrl,
} = require('../utils/emailTransporter');
const {
    isWorkflowEnabled,
    getConfiguredManagersSync,
    getEmailSettings,
    getConfiguredHrOptions,
    recordEmailDeliveryLog,
} = require('./emailSettingsService');
const { notifyLeaveStatusChange } = require('./hrNotificationService');
const { syncEmployeeVacationStatus } = require('../utils/vacationStatusFromDates');
const { invalidateListCache, invalidateApprovedLeavesCache } = require('../utils/employeeListCache');

async function execQuerySafe(query) {
    if (!query) return null;
    let res = query;
    if (typeof res.lean === 'function') {
        res = res.lean();
    }
    if (typeof res?.then === 'function') {
        res = await res;
    }
    if (res && typeof res.lean === 'function') {
        res = res.lean();
    }
    if (typeof res?.then === 'function') {
        res = await res;
    }
    return res;
}

const DEFAULT_APPROVAL_MANAGERS = [
    { name: 'Kailash', email: 'kailash@sonashi.ae' },
    { name: 'Mahesh', email: 'mahesh@sonashi.ae' }
];

const escapeHtml = (value) =>
    String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

const formatDate = (value) => {
    if (!value) return 'N/A';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return 'N/A';
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
};

const leaveDaysLabel = (leave) => {
    const n = Number(leave?.leaveDays);
    if (!Number.isFinite(n) || n < 0) return 'N/A';
    return `${n} ${n === 1 ? 'day' : 'days'}`;
};

/**
 * Normalizes configured approval managers for a leave request.
 * Uses active managers configured in EmailNotificationSettings when loaded,
 * falling back to DEFAULT_APPROVAL_MANAGERS when none are customized.
 */
function resolveConfiguredApprovalManagers(leave) {
    const managers = [];
    const seen = new Set();

    const configuredList = getConfiguredManagersSync();
    const activeConfigured = Array.isArray(configuredList)
        ? configuredList.filter((m) => m && m.active !== false && isValidEmail(m.email))
        : DEFAULT_APPROVAL_MANAGERS.map((m) => ({ managerName: m.name, email: m.email, active: true }));
    const inactiveEmailSet = new Set(
        Array.isArray(configuredList)
            ? configuredList.filter((m) => m && m.active === false && m.email).map((m) => String(m.email).trim().toLowerCase())
            : []
    );
    const inactiveNameSet = new Set(
        Array.isArray(configuredList)
            ? configuredList.filter((m) => m && m.active === false && m.managerName).map((m) => String(m.managerName).trim().toLowerCase())
            : []
    );

    const addMgr = (name, email) => {
        const cleanEmail = String(email || '').trim().toLowerCase();
        if (cleanEmail && !inactiveEmailSet.has(cleanEmail) && !seen.has(cleanEmail)) {
            seen.add(cleanEmail);
            const matchedCfg = activeConfigured.find((c) => String(c.email).toLowerCase() === cleanEmail);
            managers.push({
                name: name || matchedCfg?.managerName || (cleanEmail.startsWith('kailash') ? 'Kailash' : (cleanEmail.startsWith('mahesh') ? 'Mahesh' : cleanEmail.split('@')[0])),
                email: cleanEmail
            });
        }
    };

    // Check existing managerApprovalResponses first
    if (Array.isArray(leave?.managerApprovalResponses) && leave.managerApprovalResponses.length > 0) {
        for (const item of leave.managerApprovalResponses) {
            if (isValidEmail(item.managerEmail)) {
                addMgr(item.managerName, item.managerEmail);
            }
        }
    }

    // Check approvalManagers array
    const rawList = Array.isArray(leave?.approvalManagers) ? [...leave.approvalManagers] : [];
    if (leave?.approvalManager) rawList.push(leave.approvalManager);

    for (const raw of rawList) {
        if (!raw) continue;
        const str = String(raw).trim();
        if (isValidEmail(str)) {
            addMgr('', str);
        } else {
            const lower = str.toLowerCase();
            if (inactiveNameSet.has(lower)) continue;
            const cfgMatch = activeConfigured.find((m) => {
                const cfgName = String(m.managerName || '').trim().toLowerCase();
                return cfgName && (cfgName === lower || lower.includes(cfgName) || cfgName.includes(lower));
            });
            if (cfgMatch) {
                addMgr(cfgMatch.managerName, cfgMatch.email);
            } else if (!Array.isArray(configuredList)) {
                if (lower.includes('kailash')) {
                    addMgr('Kailash', 'kailash@sonashi.ae');
                } else if (lower.includes('mahesh')) {
                    addMgr('Mahesh', 'mahesh@sonashi.ae');
                }
            }
        }
    }

    // Fallback to active configured managers only if none were explicitly selected
    if (managers.length === 0 && rawList.length === 0) {
        for (const def of activeConfigured) {
            if (!seen.has(String(def.email).toLowerCase())) {
                addMgr(def.managerName || def.name, def.email);
            }
        }
    }

    return managers;
}

/**
 * Builds the HTML email content for Leave Approval Request sent to managers.
 */
function buildManagerApprovalRequestEmail({ leave, manager, approveUrl, rejectUrl, portalUrl }) {
    const employeeName = leave?.employeeName || 'Employee';
    const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || 'N/A';
    const leaveId = String(leave?._id || '');

    const rows = [
        ['Employee Name', employeeName],
        ['Employee ID', employeeCode],
        ['Company', leave?.company || 'Sonashi'],
        ['Department', leave?.department || 'N/A'],
        ['Leave Type', leave?.leaveType || 'N/A'],
        ['Leave Start Date', formatDate(leave?.startDate)],
        ['Leave End Date', formatDate(leave?.endDate)],
        ['Number of Leave Days', leaveDaysLabel(leave)],
        ['Reason for Leave', leave?.reason || 'N/A'],
        ['Applied On', formatDate(leave?.appliedOn || leave?.createdAt || new Date())],
        ['Request Status', 'Pending Approval'],
    ];

    const rowsHtml = rows
        .map(
            ([label, value]) => `
                <tr>
                    <td style="padding: 8px 14px 8px 0; color: #4b5563; white-space: nowrap; font-size: 14px; vertical-align: top;"><strong>${escapeHtml(label)}:</strong></td>
                    <td style="padding: 8px 0; color: #111827; font-size: 14px;">${escapeHtml(value)}</td>
                </tr>`
        )
        .join('');

    const html = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 620px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 8px; background: #ffffff;">
            <div style="border-bottom: 2px solid #2563eb; padding-bottom: 14px; margin-bottom: 20px;">
                <h2 style="color: #1e40af; margin: 0 0 6px 0; font-size: 21px;">Leave Approval Request</h2>
                <span style="font-size: 12px; color: #6b7280; font-weight: 500;">Sonashi HRMS Leave Management</span>
            </div>

            <p style="color: #374151; font-size: 15px; line-height: 1.5; margin-top: 0;">
                Dear <strong>${escapeHtml(manager.name || 'Manager')}</strong>,
            </p>
            <p style="color: #374151; font-size: 14px; line-height: 1.5;">
                A leave request has been submitted by <strong>${escapeHtml(employeeName)}</strong> (${escapeHtml(employeeCode)}) and requires your approval.
            </p>

            <div style="background: #f9fafb; border: 1px solid #f3f4f6; border-radius: 6px; padding: 16px 20px; margin: 18px 0;">
                <table style="border-collapse: collapse; width: 100%;">
                    ${rowsHtml}
                </table>
            </div>

            <div style="background: #eff6ff; border-left: 4px solid #3b82f6; padding: 12px 16px; margin: 20px 0; border-radius: 0 6px 6px 0;">
                <p style="margin: 0; font-size: 13px; color: #1e40af; line-height: 1.4;">
                    <strong>Approval Policy:</strong> Approval from <strong>ANY ONE</strong> manager is sufficient to immediately approve this leave request. If you reject while the other manager is pending, the request remains Pending until both respond.
                </p>
            </div>

            <div style="margin: 28px 0 20px 0; text-align: center;">
                ${approveUrl && rejectUrl ? `
                <a href="${escapeHtml(approveUrl)}" style="background-color: #16a34a; color: #ffffff; padding: 13px 30px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 15px; display: inline-block; margin-right: 14px; box-shadow: 0 1px 2px rgba(0,0,0,0.05);">
                    &#10003; Approve Leave
                </a>
                <a href="${escapeHtml(rejectUrl)}" style="background-color: #dc2626; color: #ffffff; padding: 13px 30px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 15px; display: inline-block; margin-right: 14px; box-shadow: 0 1px 2px rgba(0,0,0,0.05);">
                    &#10005; Reject Leave
                </a>` : ''}
                ${portalUrl ? `
                <a href="${escapeHtml(portalUrl)}" style="background-color: #f3f4f6; color: #374151; border: 1px solid #d1d5db; padding: 13px 20px; border-radius: 6px; text-decoration: none; font-weight: 500; font-size: 14px; display: inline-block;">
                    View in HRMS
                </a>` : ''}
            </div>

            <div style="margin-top: 32px; padding-top: 14px; border-top: 1px solid #e5e7eb; font-size: 11px; color: #9ca3af; text-align: center;">
                This is an automated notification from Sonashi HRMS. You can approve or reject directly using the buttons above or sign in to the portal.
            </div>
        </div>
    `;

    const subject = `Leave Approval Request: ${employeeName} (${leave?.leaveType || 'Leave'}) – Action Required`;
    return { subject, html };
}

/**
 * Builds HTML for 3-Day Automated Pending Reminder.
 */
function buildManagerReminderEmail({ leave, manager, daysPending, approveUrl, rejectUrl, portalUrl }) {
    const employeeName = leave?.employeeName || 'Employee';
    const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || 'N/A';

    const html = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 620px; margin: 0 auto; padding: 24px; border: 1px solid #fed7aa; border-radius: 8px; background: #fffdfa;">
            <div style="border-bottom: 2px solid #ea580c; padding-bottom: 14px; margin-bottom: 20px;">
                <h2 style="color: #c2410c; margin: 0 0 6px 0; font-size: 21px;">Reminder: Pending Leave Approval (${daysPending} Days Awaiting Action)</h2>
                <span style="font-size: 12px; color: #9a3412; font-weight: 500;">Sonashi HRMS Leave Management</span>
            </div>

            <p style="color: #374151; font-size: 15px; line-height: 1.5; margin-top: 0;">
                Dear <strong>${escapeHtml(manager.name || 'Manager')}</strong>,
            </p>
            <p style="color: #374151; font-size: 14px; line-height: 1.5;">
                This is a reminder that the leave request submitted by <strong>${escapeHtml(employeeName)}</strong> has been pending your approval for <strong>${daysPending} days</strong>.
            </p>

            <div style="background: #ffffff; border: 1px solid #fed7aa; border-radius: 6px; padding: 16px 20px; margin: 18px 0;">
                <p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>Employee:</strong> ${escapeHtml(employeeName)} (${escapeHtml(employeeCode)})</p>
                <p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>Leave Type:</strong> ${escapeHtml(leave?.leaveType || 'Leave')}</p>
                <p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>Duration:</strong> ${formatDate(leave?.startDate)} to ${formatDate(leave?.endDate)} (${leaveDaysLabel(leave)})</p>
                <p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>Reason:</strong> ${escapeHtml(leave?.reason || 'N/A')}</p>
                <p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>Submitted On:</strong> ${formatDate(leave?.appliedOn || leave?.createdAt || new Date())}</p>
            </div>

            <div style="margin: 28px 0 20px 0; text-align: center;">
                ${approveUrl && rejectUrl ? `
                <a href="${escapeHtml(approveUrl)}" style="background-color: #16a34a; color: #ffffff; padding: 13px 30px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 15px; display: inline-block; margin-right: 14px;">
                    &#10003; Approve Leave
                </a>
                <a href="${escapeHtml(rejectUrl)}" style="background-color: #dc2626; color: #ffffff; padding: 13px 30px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 15px; display: inline-block; margin-right: 14px;">
                    &#10005; Reject Leave
                </a>` : ''}
                ${portalUrl ? `
                <a href="${escapeHtml(portalUrl)}" style="background-color: #f3f4f6; color: #374151; border: 1px solid #d1d5db; padding: 13px 20px; border-radius: 6px; text-decoration: none; font-weight: 500; font-size: 14px; display: inline-block;">
                    View in HRMS
                </a>` : ''}
            </div>

            <div style="margin-top: 32px; padding-top: 14px; border-top: 1px solid #fed7aa; font-size: 11px; color: #9a3412; text-align: center;">
                Automated 3-day reminder from Sonashi HRMS. Reminders cease as soon as the request is finalized.
            </div>
        </div>
    `;

    const subject = `Reminder (${daysPending} Days): Pending Leave Approval for ${employeeName}`;
    return { subject, html };
}

/**
 * Builds HTML for employee approval or rejection confirmation.
 */
function buildEmployeeConfirmationEmail({ leave, status, decidedBy, remarks }) {
    const isApproved = status === 'Approved';
    const employeeName = leave?.employeeName || 'Employee';
    const link = leaveManagementUrl();

    const bannerColor = isApproved ? '#16a34a' : '#dc2626';
    const headerTitle = isApproved ? 'Leave Request Approved!' : 'Leave Request Update: Rejected';
    const badgeText = isApproved ? 'Approved' : 'Rejected';
    const badgeBg = isApproved ? '#dcfce7' : '#fee2e2';
    const badgeColor = isApproved ? '#15803d' : '#991b1b';

    const html = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 8px; background: #ffffff;">
            <div style="border-bottom: 2px solid ${bannerColor}; padding-bottom: 14px; margin-bottom: 20px;">
                <h2 style="color: ${bannerColor}; margin: 0 0 4px 0; font-size: 21px;">${headerTitle}</h2>
                <span style="font-size: 12px; color: #6b7280;">Sonashi HRMS Notification</span>
            </div>

            <p style="color: #374151; font-size: 15px; line-height: 1.5; margin-top: 0;">
                Dear <strong>${escapeHtml(employeeName)}</strong>,
            </p>
            <p style="color: #374151; font-size: 14px; line-height: 1.5;">
                Your leave request has been <strong style="color: ${bannerColor};">${badgeText.toLowerCase()}</strong>${decidedBy ? ` by <strong>${escapeHtml(decidedBy)}</strong>` : ''}.
            </p>

            <div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 6px; padding: 16px 20px; margin: 18px 0;">
                <p style="margin: 6px 0; font-size: 14px; color: #1f2937;"><strong>Leave Type:</strong> ${escapeHtml(leave?.leaveType || 'Leave')}</p>
                <p style="margin: 6px 0; font-size: 14px; color: #1f2937;"><strong>Period:</strong> ${formatDate(leave?.startDate)} to ${formatDate(leave?.endDate)} (${leaveDaysLabel(leave)})</p>
                <p style="margin: 6px 0; font-size: 14px; color: #1f2937;"><strong>Reason:</strong> ${escapeHtml(leave?.reason || 'N/A')}</p>
                <p style="margin: 6px 0; font-size: 14px; color: #1f2937;"><strong>Status:</strong> <span style="background: ${badgeBg}; color: ${badgeColor}; padding: 3px 8px; border-radius: 4px; font-weight: 600; font-size: 13px;">${badgeText}</span></p>
                ${remarks ? `<p style="margin: 6px 0; font-size: 14px; color: #1f2937;"><strong>Remarks:</strong> ${escapeHtml(remarks)}</p>` : ''}
            </div>

            ${link ? `
            <div style="margin-top: 24px; text-align: center;">
                <a href="${escapeHtml(link)}" style="background-color: #2563eb; color: #ffffff; padding: 11px 24px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 14px; display: inline-block;">
                    View in Sonashi HRMS
                </a>
            </div>` : ''}

            <div style="margin-top: 32px; padding-top: 14px; border-top: 1px solid #e5e7eb; font-size: 11px; color: #9ca3af; text-align: center;">
                This is an automated confirmation from Sonashi HRMS.
            </div>
        </div>
    `;

    const subject = `Leave Request ${badgeText} – ${employeeName} (${leave?.leaveType || 'Leave'})`;
    return { subject, html };
}

/**
 * Builds HTML email for Admin and HR status notifications.
 */
function buildAdminHrNotificationEmail({ leave, managerName, action, overallStatus, remarks, decidedAt }) {
    const employeeName = leave?.employeeName || 'Employee';
    const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || 'N/A';
    const link = leaveManagementUrl();

    const isApproved = overallStatus === 'Approved';
    const isRejected = overallStatus === 'Rejected';
    const isSubmitted = action === 'Submitted' && overallStatus === 'Pending';
    const bannerColor = isApproved ? '#16a34a' : (isRejected ? '#dc2626' : '#2563eb');
    const actionDateStr = formatDate(decidedAt || leave?.approvalDecision?.decidedAt || new Date());

    const introHtml = isSubmitted
        ? `Dear <strong>HR Team</strong>,<br/><br/>A new leave request has been submitted by <strong>${escapeHtml(employeeName)}</strong> (Employee ID: <strong>${escapeHtml(employeeCode)}</strong>) and is currently <strong>Pending Approval</strong>.`
        : isApproved
            ? `Dear <strong>HR (Melvin)</strong>,<br/><br/>The leave request for <strong>${escapeHtml(employeeName)}</strong> (Employee ID: <strong>${escapeHtml(employeeCode)}</strong>) has been <strong>Approved</strong> by <strong>${escapeHtml(managerName)}</strong> and is now ready for HR verification and review.`
            : `Manager <strong>${escapeHtml(managerName)}</strong> has responded to the leave request for <strong>${escapeHtml(employeeName)}</strong> (${escapeHtml(employeeCode)}).`;

    const html = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 8px; background: #ffffff;">
            <div style="border-bottom: 2px solid ${bannerColor}; padding-bottom: 12px; margin-bottom: 18px;">
                <h2 style="color: ${bannerColor}; margin: 0 0 4px 0; font-size: 20px;">Leave Approval Update${isApproved ? ' – Ready for HR Review' : ''}</h2>
                <span style="font-size: 12px; color: #6b7280;">Sonashi HRMS Administration</span>
            </div>

            <p style="color: #374151; font-size: 14px; line-height: 1.5; margin-top: 0;">
                ${introHtml}
            </p>

            <div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 6px; padding: 14px 18px; margin: 16px 0;">
                <p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>Employee Name:</strong> ${escapeHtml(employeeName)}</p>
                <p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>Employee ID:</strong> ${escapeHtml(employeeCode)}</p>
                <p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>Leave Type:</strong> ${escapeHtml(leave?.leaveType || 'Leave')}</p>
                <p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>Leave Dates:</strong> ${formatDate(leave?.startDate)} to ${formatDate(leave?.endDate)}</p>
                <p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>Total Leave Days:</strong> ${leaveDaysLabel(leave)}</p>
                <p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>${isSubmitted ? 'Submitted By' : (isApproved ? 'Approved By' : 'Responded By')}:</strong> ${escapeHtml(isSubmitted ? employeeName : managerName)}</p>
                <p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>${isSubmitted ? 'Submitted Date' : (isApproved ? 'Approval Date' : 'Response Date')}:</strong> ${escapeHtml(actionDateStr)}</p>
                <p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>Status:</strong> <strong>${escapeHtml(overallStatus)}</strong></p>
                ${remarks ? `<p style="margin: 4px 0; font-size: 14px; color: #1f2937;"><strong>Remarks:</strong> ${escapeHtml(remarks)}</p>` : ''}
            </div>

            ${link ? `
            <div style="margin-top: 20px;">
                <a href="${escapeHtml(link)}" style="background-color: #2563eb; color: #ffffff; padding: 10px 20px; border-radius: 6px; text-decoration: none; font-weight: 500; font-size: 14px; display: inline-block;">
                    Open Leave Management
                </a>
            </div>` : ''}
        </div>
    `;

    const subject = isSubmitted
        ? `New Leave Request Submitted: ${employeeName} (${employeeCode}) – Pending Approval`
        : `Leave Request ${overallStatus}: ${employeeName} (${employeeCode}) – ${isApproved ? 'Approved by ' : 'Response by '}${managerName}`;
    return { subject, html };
}

/**
 * Resolves Admin and HR email addresses for notifications, preserving HR_EMAIL
 * while also merging active additionalHrEmails (or explicit override) from EmailNotificationSettings.
 */
async function resolveAdminHrEmails({ UserModel = User, excludeRecipients = [] } = {}) {
    const emails = [];
    const seen = new Set();
    const excludeSet = new Set(
        (Array.isArray(excludeRecipients) ? excludeRecipients : [])
            .map((e) => String(e || '').trim().toLowerCase())
            .filter(Boolean)
    );

    const addEmail = (raw) => {
        if (!raw) return;
        String(raw).split(/[,;]/).forEach(e => {
            const clean = e.trim().toLowerCase();
            if (isValidEmail(clean) && !seen.has(clean) && !excludeSet.has(clean)) {
                seen.add(clean);
                emails.push(clean);
            }
        });
    };

    const hrOpts = await getConfiguredHrOptions().catch(() => ({ hrOverrideEnabled: false, hrOverrideEmail: '', hrEmail: '', additionalHrEmails: [] }));

    if (hrOpts.hrOverrideEnabled && hrOpts.hrOverrideEmail) {
        addEmail(hrOpts.hrOverrideEmail);
    } else {
        // Use UI-configured primary HR email, falling back to HR_EMAIL env var or default
        addEmail(hrOpts.hrEmail || process.env.HR_EMAIL || 'hr@sonashi.ae');
    }
    if (process.env.ADMIN_EMAIL) addEmail(process.env.ADMIN_EMAIL);
    (hrOpts.additionalHrEmails || []).forEach(addEmail);

    try {
        const query = UserModel.find(
            { role: { $in: ['admin', 'hr'] } },
            'emailId username role'
        );
        const users = await execQuerySafe(query);
        (users || []).forEach(u => addEmail(u.emailId));
    } catch (err) {
        console.error('[LeaveWorkflow] Error fetching admin/hr emails:', err?.message || err);
    }

    return emails;
}

/**
 * Initializes managerApprovalResponses and dispatches submission emails to both managers.
 */
async function initAndSendLeaveApprovalWorkflow(leave, options = {}) {
    const leaveId = String(leave?._id || '');
    if (!leave) return { skipped: 'no_leave' };

    await getEmailSettings().catch(() => null);
    const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
    const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
    const backendBase = options.backendBaseUrl !== undefined ? String(options.backendBaseUrl || '').trim().replace(/\/+$/, '') : getBackendBaseUrl();
    const portalUrl = options.portalUrl !== undefined ? String(options.portalUrl || '').trim() : leaveManagementUrl();

    const managers = resolveConfiguredApprovalManagers(leave);
    if (!managers || managers.length === 0) {
        console.warn(`[LeaveWorkflow] No managers resolved for leave ${leaveId}`);
        return { skipped: 'no_managers' };
    }

    // Generate tokens and initialize managerApprovalResponses
    const responses = managers.map(mgr => {
        const token = crypto.randomBytes(24).toString('hex');
        return {
            managerEmail: mgr.email.toLowerCase(),
            managerName: mgr.name,
            action: 'Pending',
            respondedAt: null,
            remarks: '',
            actionToken: token
        };
    });

    const approvalManagersList = managers.map(m => m.email);

    // Save initial workflow state on LeaveRequest
    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
        try {
            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                $set: {
                    approvalManagers: approvalManagersList,
                    approvalManager: approvalManagersList[0] || '',
                    managerApprovalResponses: responses,
                    'approvalDecision.finalStatus': 'Pending'
                }
            });
            leave.managerApprovalResponses = responses;
            leave.approvalManagers = approvalManagersList;
        } catch (dbErr) {
            console.error(`[LeaveWorkflow] Error updating workflow responses on leave ${leaveId}:`, dbErr?.message || dbErr);
        }
    }

    const managerNotifyEnabled = await isWorkflowEnabled('managerApprovalNotification');
    if (!managerNotifyEnabled) {
        console.log(`[LeaveWorkflow] managerApprovalNotification disabled in settings — skipping manager emails for leave ${leaveId}.`);
        return { sent: [], failed: [], skipped: 'workflow_disabled', responses };
    }

    if (!transporter) {
        const errMsg = 'SMTP transporter unavailable or missing credentials';
        console.warn(`[LeaveWorkflow] ${errMsg} for leave ${leaveId}`);
        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
            try {
                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                    $set: {
                        'adminLeaveNotifications.submissionEmailSent': false,
                        'adminLeaveNotifications.lastError': errMsg,
                    }
                });
            } catch (_) {}
        }
        for (const resp of responses) {
            await recordEmailDeliveryLog({
                leaveRequestId: leaveId,
                employeeName: leave.employeeName,
                employeeId: leave.employeeId || leave.linkedEmployeeCode || '',
                notificationType: 'Manager Approval Notification',
                workflowEvent: 'managerApprovalNotification',
                recipientEmail: resp.managerEmail,
                recipientName: resp.managerName,
                recipientRole: 'Manager',
                subject: `Leave Approval Request: ${leave.employeeName || 'Employee'}`,
                deliveryStatus: 'Failed',
                failureReason: errMsg,
                dedupeKey: `${leaveId}:managerApprovalNotification:${resp.managerEmail}`,
            });
        }
        return { sent: [], failed: managers.map(m => m.email), errors: [errMsg], skipped: 'no_transporter', responses };
    }

    const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
    const sent = [];
    const failed = [];
    const errors = [];

    for (const resp of responses) {
        const approveUrl = backendBase ? `${backendBase}/api/leave-requests/decision?token=${resp.actionToken}&action=approve` : '';
        const rejectUrl = backendBase ? `${backendBase}/api/leave-requests/decision?token=${resp.actionToken}&action=reject` : '';

        const { subject, html } = buildManagerApprovalRequestEmail({
            leave,
            manager: { name: resp.managerName, email: resp.managerEmail },
            approveUrl,
            rejectUrl,
            portalUrl
        });

        const mailRes = await sendMailChecked(transporter, {
            from: sender,
            to: resp.managerEmail,
            subject,
            html
        });
        await recordEmailDeliveryLog({
            leaveRequestId: leaveId,
            employeeName: leave.employeeName,
            employeeId: leave.employeeId || leave.linkedEmployeeCode || '',
            notificationType: 'Manager Approval Notification',
            workflowEvent: 'managerApprovalNotification',
            recipientEmail: resp.managerEmail,
            recipientName: resp.managerName,
            recipientRole: 'Manager',
            subject,
            deliveryStatus: mailRes.ok ? 'Sent' : 'Failed',
            messageId: mailRes.messageId || '',
            smtpResponse: mailRes.response || '',
            failureReason: mailRes.ok ? '' : (mailRes.error || 'SMTP send failure'),
            dedupeKey: `${leaveId}:managerApprovalNotification:${resp.managerEmail}`,
            retryPayload: { from: sender, subject, html, managerName: resp.managerName, actionToken: resp.actionToken },
        });
        if (mailRes.ok) {
            sent.push(resp.managerEmail);
            console.log(`[LeaveWorkflow] Approval email dispatched to ${resp.managerEmail} for leave ${leaveId}`);
        } else {
            console.error(`[LeaveWorkflow] Email dispatch failed to ${resp.managerEmail}:`, mailRes.error);
            failed.push(resp.managerEmail);
            errors.push(`${resp.managerEmail}: ${mailRes.error}`);
        }
    }

    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
        try {
            const updateDoc = {
                'adminLeaveNotifications.submissionEmailSent': sent.length > 0,
                'adminLeaveNotifications.lastError': failed.length > 0 ? errors.join('; ') : '',
            };
            if (sent.length > 0) {
                updateDoc['adminLeaveNotifications.submissionEmailSentAt'] = new Date();
                updateDoc['adminLeaveNotifications.submissionEmailRecipient'] = sent.join(', ');
            }
            await LeaveRequestModel.findByIdAndUpdate(leaveId, { $set: updateDoc });
        } catch (_) {}
    }

    return { sent, failed, errors, responses };
}

/**
 * Handles a manager's decision (Approve or Reject), whether initiated via email link or HRMS portal.
 */
async function handleManagerDecision({
    leaveId,
    token,
    managerEmail,
    action, // 'approve' | 'reject' | 'Approved' | 'Rejected'
    remarks = '',
    actorUser = null,
    io = null,
    options = {}
}) {
    await getEmailSettings().catch(() => null);
    const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
    const EmployeeModel = options.EmployeeModel || Employee;
    const UserModel = options.UserModel || User;
    const transporter = options.transporter || getLeaveTransporter();

    // 1. Locate leave request
    let leave = null;
    if (token) {
        leave = await LeaveRequestModel.findOne({ 'managerApprovalResponses.actionToken': token });
    } else if (leaveId) {
        leave = await LeaveRequestModel.findById(leaveId);
    }

    if (!leave) {
        return { success: false, status: 'not_found', message: 'Leave request not found or link has expired.' };
    }

    const currentStatus = leave.status;

    // 2. Prevent duplicate processing if already finalized
    if (currentStatus === 'Approved') {
        const approvedBy = leave.approvalDecision?.decidedBy || 'an approval manager';
        const approvedAt = formatDate(leave.approvalDecision?.decidedAt || leave.adminApprovedAt);
        return {
            success: false,
            alreadyFinal: true,
            status: 'Approved',
            leave,
            message: `This leave request has already been approved by ${approvedBy} on ${approvedAt}. Duplicate processing prevented.`
        };
    }

    if (currentStatus === 'Rejected') {
        return {
            success: false,
            alreadyFinal: true,
            status: 'Rejected',
            leave,
            message: 'This leave request has already been finalized as rejected.'
        };
    }

    if (currentStatus === 'Cancelled') {
        return {
            success: false,
            alreadyFinal: true,
            status: 'Cancelled',
            leave,
            message: 'This leave request was cancelled by the employee.'
        };
    }

    // 3. Identify acting manager
    let targetIndex = -1;
    const responses = Array.isArray(leave.managerApprovalResponses)
        ? [...leave.managerApprovalResponses]
        : [];

    if (token) {
        targetIndex = responses.findIndex(r => r.actionToken === token);
    } else if (managerEmail) {
        const clean = String(managerEmail).trim().toLowerCase();
        targetIndex = responses.findIndex(r => r.managerEmail === clean);
    } else if (actorUser) {
        const uEmail = String(actorUser.emailId || '').trim().toLowerCase();
        const uName = String(actorUser.username || '').trim().toLowerCase();
        targetIndex = responses.findIndex(
            r => r.managerEmail === uEmail || r.managerName.toLowerCase() === uName
        );
    }

    // If manager responses weren't initialized yet, initialize them
    if (targetIndex === -1 && responses.length === 0) {
        const mgrs = resolveConfiguredApprovalManagers(leave);
        mgrs.forEach(m => {
            responses.push({
                managerEmail: m.email.toLowerCase(),
                managerName: m.name,
                action: 'Pending',
                respondedAt: null,
                remarks: '',
                actionToken: crypto.randomBytes(24).toString('hex')
            });
        });
        if (managerEmail) {
            targetIndex = responses.findIndex(r => r.managerEmail === String(managerEmail).toLowerCase());
        } else if (actorUser) {
            const uEmail = String(actorUser.emailId || '').trim().toLowerCase();
            const uName = String(actorUser.username || '').trim().toLowerCase();
            targetIndex = responses.findIndex(
                r => r.managerEmail === uEmail || r.managerName.toLowerCase() === uName
            );
        }
        if (targetIndex === -1 && responses.length > 0) targetIndex = 0;
    }

    if (targetIndex === -1) {
        const actingEmail = managerEmail || actorUser?.emailId || 'manager@sonashi.ae';
        const actingName = actorUser?.username || (actingEmail.startsWith('kailash') ? 'Kailash' : (actingEmail.startsWith('mahesh') ? 'Mahesh' : 'Manager'));
        responses.push({
            managerEmail: actingEmail.toLowerCase(),
            managerName: actingName,
            action: 'Pending',
            respondedAt: null,
            remarks: '',
            actionToken: crypto.randomBytes(24).toString('hex')
        });
        targetIndex = responses.length - 1;
    }

    const currentMgr = responses[targetIndex];

    // Check if this manager's action was already closed or decided
    if (currentMgr.action === 'Closed') {
        return {
            success: false,
            alreadyFinal: true,
            status: 'Approved',
            leave,
            message: 'Your approval action was closed because another manager already approved this leave request.'
        };
    }

    if (currentMgr.action === 'Approved' || (currentMgr.action === 'Rejected' && action.toLowerCase().includes('reject'))) {
        return {
            success: false,
            alreadyFinal: true,
            status: leave.status,
            leave,
            message: `You have already recorded your decision (${currentMgr.action}) on ${formatDate(currentMgr.respondedAt)}.`
        };
    }

    const isApprove = String(action).toLowerCase().includes('approve');
    const decisionAction = isApprove ? 'Approved' : 'Rejected';
    const decisionTime = new Date();

    currentMgr.action = decisionAction;
    currentMgr.respondedAt = decisionTime;
    currentMgr.remarks = remarks || (isApprove ? `Approved by ${currentMgr.managerName}` : `Rejected by ${currentMgr.managerName}`);

    let overallStatus = 'Pending';
    let isFinalDecision = false;

    // 4. Evaluate Workflow Rules
    if (isApprove) {
        // ANY ONE approval immediately approves the request!
        overallStatus = 'Approved';
        isFinalDecision = true;

        // Close pending action for any other manager to prevent duplicate processing
        responses.forEach((resp, idx) => {
            if (idx !== targetIndex && resp.action === 'Pending') {
                resp.action = 'Closed';
                resp.remarks = `Closed automatically after approval by ${currentMgr.managerName}`;
            }
        });
    } else {
        // Rejection logic:
        // Check if all managers have now rejected
        const allRejected = responses.length > 0 && responses.every(r => r.action === 'Rejected');
        if (allRejected) {
            overallStatus = 'Rejected';
            isFinalDecision = true;
        } else {
            // One manager rejected while the other is still pending: Keep overall request Pending
            overallStatus = 'Pending';
            isFinalDecision = false;
        }
    }

    // 5. Update Database Record
    const updateFields = {
        managerApprovalResponses: responses,
        status: overallStatus
    };

    if (isFinalDecision) {
        updateFields.approvalDecision = {
            finalStatus: overallStatus,
            decidedBy: currentMgr.managerName,
            decidedByEmail: currentMgr.managerEmail,
            decidedAt: decisionTime,
            remarks: currentMgr.remarks
        };
        if (overallStatus === 'Approved') {
            updateFields.adminApprovedAt = decisionTime;
            updateFields.adminApprovedBy = actorUser?._id || actorUser?.id || null;
            updateFields.changeStatus = 'Approved';
        } else if (overallStatus === 'Rejected') {
            updateFields.changeStatus = 'Rejected';
        }
    } else {
        updateFields.changeStatus = 'Modified';
    }

    const auditEntry = {
        changeStatus: updateFields.changeStatus,
        changedBy: currentMgr.managerName || currentMgr.managerEmail,
        changedByUser: actorUser?._id || actorUser?.id || null,
        changedOn: decisionTime,
        remarks: isFinalDecision
            ? (overallStatus === 'Approved'
                ? `Approved by ${currentMgr.managerName}`
                : `Rejected by all approval managers (${currentMgr.managerName})`)
            : `${currentMgr.managerName} recorded rejection. Request remains Pending awaiting other manager decision.`
    };

    updateFields.changedBy = auditEntry.changedBy;
    updateFields.changedOn = auditEntry.changedOn;
    updateFields.changeRemarks = auditEntry.remarks;

    const updatedLeave = await LeaveRequestModel.findByIdAndUpdate(
        leave._id,
        {
            $set: updateFields,
            $push: { statusChangeHistory: auditEntry }
        },
        { new: true, runValidators: true }
    );

    try {
        invalidateListCache();
        invalidateApprovedLeavesCache();
    } catch (_) {}

    if (overallStatus === 'Approved') {
        try {
            if (typeof options.syncEmployeeVacationStatus === 'function') {
                await options.syncEmployeeVacationStatus(updatedLeave);
            }
        } catch (syncErr) {
            console.error('[LeaveWorkflow] Error syncing vacation status:', syncErr?.message || syncErr);
        }
    }

    // 6. Notifications: Employee Confirmation & Admin/HR Alerts
    const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
    const emailErrors = [];
    const emailSent = [];
    const emailFailed = [];

    // (A) Employee confirmation email if finalized
    if (isFinalDecision) {
        if (!transporter) {
            emailErrors.push('Employee confirmation skipped: SMTP transporter unavailable or missing credentials');
        } else {
            const empRes = await sendEmployeeDecisionEmail(updatedLeave, {
                status: overallStatus,
                decidedBy: currentMgr.managerName,
                remarks: currentMgr.remarks,
                transporter,
                sender,
                EmployeeModel,
                UserModel,
                LeaveRequestModel
            });
            if (empRes?.sent?.length) emailSent.push(...empRes.sent);
            if (empRes?.failed?.length) emailFailed.push(...empRes.failed);
            if (empRes?.error) emailErrors.push(empRes.error);
        }
    }

    // (B) Admin / HR Notifications
    if (!transporter) {
        emailErrors.push('Admin/HR notification skipped: SMTP transporter unavailable or missing credentials');
    } else {
        const hrRes = await sendAdminHrNotification({
            leave: updatedLeave,
            managerName: currentMgr.managerName,
            action: decisionAction,
            overallStatus,
            remarks: currentMgr.remarks,
            transporter,
            sender,
            UserModel
        });
        if (hrRes?.sent?.length) emailSent.push(...hrRes.sent);
        if (hrRes?.failed?.length) emailFailed.push(...hrRes.failed);
        if (hrRes?.errors?.length) emailErrors.push(...hrRes.errors);
    }

    if (LeaveRequestModel?.findByIdAndUpdate) {
        try {
            await LeaveRequestModel.findByIdAndUpdate(updatedLeave._id, {
                $set: {
                    'adminLeaveNotifications.lastError': emailErrors.length > 0 ? emailErrors.join('; ') : '',
                }
            });
        } catch (_) {}
    }

    // (C) Socket.io in-app notification dropdown update
    if (io) {
        try {
            await notifyLeaveStatusChange(io, updatedLeave, overallStatus, currentMgr.managerName);
        } catch (err) {
            console.error('[LeaveWorkflow] Socket notification error:', err?.message || err);
        }
    }

    return {
        success: true,
        finalStatus: overallStatus,
        isFinalDecision,
        managerName: currentMgr.managerName,
        managerEmail: currentMgr.managerEmail,
        action: decisionAction,
        leave: updatedLeave,
        emailStatus: {
            sent: emailSent,
            failed: emailFailed,
            errors: emailErrors,
        },
        message: overallStatus === 'Approved'
            ? `Leave request approved successfully by ${currentMgr.managerName}.`
            : (overallStatus === 'Rejected'
                ? `Leave request rejected. Both approval managers have rejected the request.`
                : `Rejection recorded for ${currentMgr.managerName}. Leave request remains Pending awaiting decision from other approval manager.`)
    };
}

/**
 * Sends confirmation email to the employee upon final Approval or Rejection.
 */
async function sendEmployeeDecisionEmail(leave, { status, decidedBy, remarks, transporter, sender, EmployeeModel = Employee, UserModel = User, LeaveRequestModel = LeaveRequest }) {
    const workflowKey = status === 'Approved' ? 'leaveApprovedNotification' : 'leaveRejectedNotification';
    const notifType = status === 'Approved' ? 'Leave Approved Notification' : 'Leave Rejected Notification';
    if (!(await isWorkflowEnabled(workflowKey))) {
        console.log(`[LeaveWorkflow] ${workflowKey} disabled in settings — skipping employee confirmation for ${leave?._id}`);
        return { sent: [], failed: [], skipped: 'workflow_disabled' };
    }
    if (status === 'Approved' && leave?.employeeApprovalEmailSent) {
        console.log(`[LeaveWorkflow] Employee approval confirmation already sent for ${leave._id}. Skipping duplicate.`);
        return { sent: [], failed: [], skipped: 'already_sent' };
    }

    let employeeEmail = null;
    let employeeName = leave.employeeName || 'Employee';

    if (isValidEmail(leave.emailId)) {
        employeeEmail = leave.emailId.trim().toLowerCase();
    }

    if (!employeeEmail) {
        try {
            let emp = null;
            if (leave.employeeRecordId) {
                emp = await execQuerySafe(EmployeeModel.findById(leave.employeeRecordId));
            } else if (leave.employeeId) {
                emp = await execQuerySafe(EmployeeModel.findOne({ employeeId: leave.employeeId }));
            }
            if (isValidEmail(emp?.emailId)) {
                employeeEmail = emp.emailId.trim().toLowerCase();
                employeeName = emp.employeeName || employeeName;
            }
        } catch (_) {}
    }

    if (!employeeEmail && leave.employee) {
        try {
            const user = await execQuerySafe(UserModel.findById(leave.employee));
            if (isValidEmail(user?.emailId)) {
                employeeEmail = user.emailId.trim().toLowerCase();
                employeeName = user.username || employeeName;
            }
        } catch (_) {}
    }

    if (!employeeEmail) {
        const msg = `No valid email found for employee ${employeeName} (${leave._id})`;
        console.warn(`[LeaveWorkflow] ${msg}`);
        return { sent: [], failed: [], skipped: 'no_employee_email', error: msg };
    }

    const { subject, html } = buildEmployeeConfirmationEmail({ leave, status, decidedBy, remarks });

    const mailRes = await sendMailChecked(transporter, {
        from: sender,
        to: employeeEmail,
        subject,
        html
    });

    await recordEmailDeliveryLog({
        leaveRequestId: leave?._id,
        employeeName: leave?.employeeName || employeeName,
        employeeId: leave?.employeeId || leave?.linkedEmployeeCode || '',
        notificationType: notifType,
        workflowEvent: workflowKey,
        recipientEmail: employeeEmail,
        recipientName: employeeName,
        recipientRole: 'Employee',
        subject,
        deliveryStatus: mailRes.ok ? 'Sent' : 'Failed',
        messageId: mailRes.messageId || '',
        smtpResponse: mailRes.response || '',
        failureReason: mailRes.ok ? '' : (mailRes.error || 'SMTP send failure'),
        dedupeKey: `${String(leave?._id || '')}:${workflowKey}:${employeeEmail}`,
        retryPayload: { from: sender, subject, html },
    });

    if (!mailRes.ok) {
        console.error(`[LeaveWorkflow] Employee ${status} confirmation failed for ${employeeEmail}:`, mailRes.error);
        return { sent: [], failed: [employeeEmail], error: mailRes.error };
    }

    console.log(`[LeaveWorkflow] ${status} confirmation email sent to employee ${employeeEmail}`);

    if (status === 'Approved' && LeaveRequestModel?.findByIdAndUpdate) {
        try {
            await LeaveRequestModel.findByIdAndUpdate(leave._id, {
                $set: {
                    employeeApprovalEmailSent: true,
                    employeeApprovalEmailSentAt: new Date()
                }
            });
            leave.employeeApprovalEmailSent = true;
        } catch (_) {}
    }
    return { sent: [employeeEmail], failed: [] };
}

/**
 * Sends notification email to Admin and HR users when a manager responds.
 */
async function sendAdminHrNotification({ leave, managerName, action, overallStatus, remarks, transporter, sender, UserModel = User, LeaveRequestModel = LeaveRequest, excludeRecipients = [] }) {
    if (!(await isWorkflowEnabled('hrLeaveRequestNotification'))) {
        console.log(`[LeaveWorkflow] hrLeaveRequestNotification disabled in settings — skipping HR email for ${leave?._id}`);
        return { sent: [], failed: [], skipped: 'workflow_disabled' };
    }
    const recipients = await resolveAdminHrEmails({ UserModel, excludeRecipients });
    if (recipients.length === 0) return { sent: [], failed: [], errors: ['No Admin/HR recipients configured'] };
    if (!transporter) {
        for (const to of recipients) {
            await recordEmailDeliveryLog({
                leaveRequestId: leave?._id,
                employeeName: leave?.employeeName || '',
                employeeId: leave?.employeeId || leave?.linkedEmployeeCode || '',
                notificationType: 'HR Leave Request Notification',
                workflowEvent: 'hrLeaveRequestNotification',
                recipientEmail: to,
                recipientRole: 'HR',
                subject: `Leave Request ${overallStatus}: ${leave?.employeeName || 'Employee'}`,
                deliveryStatus: 'Failed',
                failureReason: 'SMTP transporter unavailable or missing credentials',
                dedupeKey: `${String(leave?._id || '')}:hrLeaveRequestNotification:${action}:${to}`,
            });
        }
        return { sent: [], failed: recipients, errors: ['SMTP transporter unavailable or missing credentials'] };
    }

    const { subject, html } = buildAdminHrNotificationEmail({
        leave,
        managerName,
        action,
        overallStatus,
        remarks
    });

    const sent = [];
    const failed = [];
    const errors = [];

    for (const to of recipients) {
        const mailRes = await sendMailChecked(transporter, {
            from: sender,
            to,
            subject,
            html
        });
        await recordEmailDeliveryLog({
            leaveRequestId: leave?._id,
            employeeName: leave?.employeeName || '',
            employeeId: leave?.employeeId || leave?.linkedEmployeeCode || '',
            notificationType: 'HR Leave Request Notification',
            workflowEvent: 'hrLeaveRequestNotification',
            recipientEmail: to,
            recipientRole: 'HR',
            subject,
            deliveryStatus: mailRes.ok ? 'Sent' : 'Failed',
            messageId: mailRes.messageId || '',
            smtpResponse: mailRes.response || '',
            failureReason: mailRes.ok ? '' : (mailRes.error || 'SMTP send failure'),
            dedupeKey: `${String(leave?._id || '')}:hrLeaveRequestNotification:${action}:${to}`,
            retryPayload: { from: sender, subject, html },
        });
        if (mailRes.ok) {
            console.log(`[LeaveWorkflow] Admin/HR notification email sent to ${to}`);
            sent.push(to);
        } else {
            console.error(`[LeaveWorkflow] Failed to send Admin/HR email to ${to}:`, mailRes.error);
            failed.push(to);
            errors.push(`${to}: ${mailRes.error}`);
        }
    }

    if (failed.length > 0 && leave?._id && LeaveRequestModel?.findByIdAndUpdate) {
        try {
            await LeaveRequestModel.findByIdAndUpdate(leave._id, {
                $set: { 'adminLeaveNotifications.lastError': errors.join('; ') }
            });
        } catch (_) {}
    }

    return { sent, failed, errors };
}

/**
 * Sends automated 3-day reminders ONLY to managers who have not responded.
 * Stops reminders once request is approved or rejected and prevents repeated notifications
 * to already-notified recipients.
 */
async function sendThreeDayPendingReminders(options = {}) {
    if (!(await isWorkflowEnabled('leaveReminderNotification'))) {
        console.log('[LeaveWorkflow] leaveReminderNotification disabled in settings — skipping 3-day reminders.');
        return [];
    }
    await getEmailSettings().catch(() => null);
    const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
    const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
    const backendBase = options.backendBaseUrl !== undefined ? String(options.backendBaseUrl || '').trim().replace(/\/+$/, '') : getBackendBaseUrl();
    const portalUrl = options.portalUrl !== undefined ? String(options.portalUrl || '').trim() : leaveManagementUrl();
    const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;

    const now = options.now ? new Date(options.now) : new Date();
    const MS_PER_DAY = 1000 * 60 * 60 * 24;

    try {
        const pendingLeaves = await LeaveRequestModel.find({ status: 'Pending' });
        const results = [];

        for (const leave of (pendingLeaves || [])) {
            if (leave.status !== 'Pending') continue;

            const appliedDate = leave.appliedOn ? new Date(leave.appliedOn) : (leave.createdAt ? new Date(leave.createdAt) : null);
            if (!appliedDate || isNaN(appliedDate.getTime())) continue;

            const daysPending = Math.floor((now.getTime() - appliedDate.getTime()) / MS_PER_DAY);
            if (daysPending < 3) continue;

            // Throttle: avoid sending more than once every 20 hours
            if (leave.lastApprovalReminderAt) {
                const msSinceLast = now.getTime() - new Date(leave.lastApprovalReminderAt).getTime();
                if (msSinceLast < 20 * 60 * 60 * 1000) continue;
            }

            // Identify managers who have NOT responded (action === 'Pending')
            const pendingManagers = (leave.managerApprovalResponses || []).filter(r => r.action === 'Pending');
            if (pendingManagers.length === 0) continue;

            // Deduplicate: skip recipients already notified for this same daysGap
            const historyEntries = Array.isArray(leave.approvalReminderHistory) ? leave.approvalReminderHistory : [];
            const alreadyNotifiedForDay = new Set();
            historyEntries
                .filter((h) => Number(h?.daysGap) === daysPending)
                .forEach((h) => {
                    (h.recipients || []).forEach((email) => alreadyNotifiedForDay.add(String(email).trim().toLowerCase()));
                });

            const managersToNotify = pendingManagers.filter(
                (resp) => !alreadyNotifiedForDay.has(String(resp.managerEmail || '').trim().toLowerCase())
            );
            if (managersToNotify.length === 0) continue;

            if (!transporter) {
                const errMsg = 'SMTP transporter unavailable or missing credentials';
                if (LeaveRequestModel?.findByIdAndUpdate) {
                    try {
                        await LeaveRequestModel.findByIdAndUpdate(leave._id, {
                            $set: { 'adminLeaveNotifications.lastError': errMsg }
                        });
                    } catch (_) {}
                }
                results.push({ leaveId: leave._id, sent: [], failed: managersToNotify.map(m => m.managerEmail), error: errMsg, daysPending });
                continue;
            }

            const sent = [];
            const failed = [];
            const errors = [];
            for (const resp of managersToNotify) {
                let token = resp.actionToken;
                if (!token) {
                    token = crypto.randomBytes(24).toString('hex');
                    resp.actionToken = token;
                }

                const approveUrl = backendBase ? `${backendBase}/api/leave-requests/decision?token=${token}&action=approve` : '';
                const rejectUrl = backendBase ? `${backendBase}/api/leave-requests/decision?token=${token}&action=reject` : '';

                const { subject, html } = buildManagerReminderEmail({
                    leave,
                    manager: { name: resp.managerName, email: resp.managerEmail },
                    daysPending,
                    approveUrl,
                    rejectUrl,
                    portalUrl
                });

                const mailRes = await sendMailChecked(transporter, {
                    from: sender,
                    to: resp.managerEmail,
                    subject,
                    html
                });
                await recordEmailDeliveryLog({
                    leaveRequestId: leave?._id,
                    employeeName: leave?.employeeName || '',
                    employeeId: leave?.employeeId || leave?.linkedEmployeeCode || '',
                    notificationType: 'Leave Reminder Notification',
                    workflowEvent: 'leaveReminderNotification',
                    recipientEmail: resp.managerEmail,
                    recipientName: resp.managerName,
                    recipientRole: 'Manager',
                    subject,
                    deliveryStatus: mailRes.ok ? 'Sent' : 'Failed',
                    messageId: mailRes.messageId || '',
                    smtpResponse: mailRes.response || '',
                    failureReason: mailRes.ok ? '' : (mailRes.error || 'SMTP send failure'),
                    dedupeKey: `${String(leave?._id || '')}:leaveReminderNotification:${daysPending}:${resp.managerEmail}`,
                    retryPayload: { from: sender, subject, html, managerName: resp.managerName, actionToken: resp.actionToken },
                });
                if (mailRes.ok) {
                    sent.push(resp.managerEmail);
                    console.log(`[LeaveWorkflow] 3-day reminder sent to ${resp.managerEmail} for leave ${leave._id}`);
                } else {
                    failed.push(resp.managerEmail);
                    errors.push(`${resp.managerEmail}: ${mailRes.error}`);
                    console.error(`[LeaveWorkflow] Reminder failed for ${resp.managerEmail}:`, mailRes.error);
                }
            }

            if (sent.length > 0 && LeaveRequestModel?.findByIdAndUpdate) {
                await LeaveRequestModel.findByIdAndUpdate(leave._id, {
                    $set: {
                        lastApprovalReminderAt: now,
                        managerApprovalResponses: leave.managerApprovalResponses,
                        'adminLeaveNotifications.lastError': failed.length > 0 ? errors.join('; ') : '',
                    },
                    $push: {
                        approvalReminderHistory: {
                            sentAt: now,
                            daysGap: daysPending,
                            recipients: sent
                        }
                    }
                });
                results.push({ leaveId: leave._id, sent, failed, errors, daysPending });
            } else if (failed.length > 0 && LeaveRequestModel?.findByIdAndUpdate) {
                await LeaveRequestModel.findByIdAndUpdate(leave._id, {
                    $set: { 'adminLeaveNotifications.lastError': errors.join('; ') }
                });
                results.push({ leaveId: leave._id, sent: [], failed, errors, daysPending });
            }
        }

        return results;
    } catch (err) {
        console.error('[LeaveWorkflow] Error checking 3-day pending reminders:', err?.message || err);
        return [];
    }
}

/**
 * Renders a clean, branded HTML response page for manager one-click action links.
 */
function renderDecisionHtmlPage({ title, heading, status, message, leave, managerName, isSuccess }) {
    const isApproved = status === 'Approved';
    const isPending = status === 'Pending';
    const bannerColor = isApproved ? '#16a34a' : (isPending ? '#2563eb' : '#dc2626');
    const icon = isApproved ? '&#10003;' : (isPending ? '&#8505;' : '&#10005;');
    const portalUrl = leaveManagementUrl();

    return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(title || 'Leave Request Decision - Sonashi HRMS')}</title>
    <style>
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
            background-color: #f3f4f6;
            color: #1f2937;
            margin: 0;
            padding: 40px 16px;
            display: flex;
            align-items: center;
            justify-content: center;
            min-height: 80vh;
        }
        .card {
            background: #ffffff;
            border-radius: 12px;
            box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -1px rgba(0, 0, 0, 0.06);
            max-width: 540px;
            width: 100%;
            overflow: hidden;
            border: 1px solid #e5e7eb;
        }
        .header {
            background-color: ${bannerColor};
            color: #ffffff;
            padding: 24px;
            text-align: center;
        }
        .icon {
            font-size: 38px;
            line-height: 1;
            margin-bottom: 8px;
        }
        .content {
            padding: 28px 24px;
        }
        .details-box {
            background-color: #f9fafb;
            border: 1px solid #e5e7eb;
            border-radius: 8px;
            padding: 16px;
            margin: 18px 0;
            font-size: 14px;
        }
        .details-box p {
            margin: 6px 0;
        }
        .btn {
            display: inline-block;
            background-color: #2563eb;
            color: #ffffff;
            text-decoration: none;
            padding: 12px 24px;
            border-radius: 6px;
            font-weight: 600;
            font-size: 14px;
            text-align: center;
        }
        .footer {
            margin-top: 24px;
            font-size: 12px;
            color: #9ca3af;
            text-align: center;
        }
    </style>
</head>
<body>
    <div class="card">
        <div class="header">
            <div class="icon">${icon}</div>
            <h2 style="margin: 0; font-size: 22px;">${escapeHtml(heading)}</h2>
        </div>
        <div class="content">
            <p style="font-size: 15px; line-height: 1.5; color: #374151;">
                ${escapeHtml(message)}
            </p>
            ${leave ? `
            <div class="details-box">
                <p><strong>Employee:</strong> ${escapeHtml(leave.employeeName || 'N/A')}</p>
                <p><strong>Leave Type:</strong> ${escapeHtml(leave.leaveType || 'Leave')}</p>
                <p><strong>Period:</strong> ${formatDate(leave.startDate)} to ${formatDate(leave.endDate)} (${leaveDaysLabel(leave)})</p>
                <p><strong>Current Status:</strong> <span style="font-weight: bold; color: ${bannerColor};">${escapeHtml(leave.status || status)}</span></p>
            </div>
            ` : ''}
            ${portalUrl ? `
            <div style="text-align: center; margin-top: 24px;">
                <a href="${escapeHtml(portalUrl)}" class="btn">Open Sonashi HRMS</a>
            </div>` : ''}
            <div class="footer">
                Sonashi HRMS Leave Management System &copy; ${new Date().getFullYear()}
            </div>
        </div>
    </div>
</body>
</html>
    `;
}

module.exports = {
    DEFAULT_APPROVAL_MANAGERS,
    resolveConfiguredApprovalManagers,
    buildManagerApprovalRequestEmail,
    buildManagerReminderEmail,
    buildEmployeeConfirmationEmail,
    buildAdminHrNotificationEmail,
    resolveAdminHrEmails,
    initAndSendLeaveApprovalWorkflow,
    handleManagerDecision,
    sendEmployeeDecisionEmail,
    sendAdminHrNotification,
    sendThreeDayPendingReminders,
    renderDecisionHtmlPage
};
