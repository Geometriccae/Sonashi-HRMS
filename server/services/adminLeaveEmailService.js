/**
 * Admin-to-Manager Leave Email Notification Service.
 *
 * Implements the notification workflow when an Admin user submits, or when
 * an assigned Manager approves or rejects, an Admin leave request.
 *
 * Reuses the existing Nodemailer Gmail SMTP transport (EMAIL_USER / EMAIL_PASS)
 * and existing Leave Management routing.
 */

const User = require('../models/User');
const Employee = require('../models/Employee');
const LeaveRequest = require('../models/LeaveRequest');
const { getPendingLeaveRecipients } = require('./pendingLeaveEmailService');
const {
    EMAIL_RE,
    isValidEmail,
    getLeaveTransporter,
    sendMailChecked,
    leaveManagementUrl,
} = require('../utils/emailTransporter');

function escapeRegex(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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

/** Helper to await Mongoose queries or plain mock promises safely. */
async function execQuery(query) {
    if (!query) return null;
    if (typeof query.lean === 'function') {
        return query.lean();
    }
    return query;
}

/**
 * Dynamically resolves the assigned Reporting Manager's email and name.
 * Hierarchy:
 *  1. Search by leave.reportingManager in Employee and User records.
 *  2. Search by employee.reportingManager from the employee's master record.
 *  3. If no manager assigned, fallback to authorize users (role: 'authorize_user').
 *  4. Fallback to configured pending leave recipients.
 *
 * Never hardcodes emails.
 */
async function resolveManagerRecipientWithMeta(leave, { EmployeeModel = Employee, UserModel = User } = {}) {
    if (!leave) return { recipient: null, errorReason: 'No leave request provided' };

    let managerName = String(leave.reportingManager || '').trim().replace(/\s+/g, ' ');

    // If no manager name on leave record, check requester Employee master record
    if (!managerName) {
        try {
            let requesterEmp = null;
            if (leave.employeeRecordId) {
                requesterEmp = await execQuery(EmployeeModel.findById(leave.employeeRecordId));
            } else if (leave.employeeId) {
                requesterEmp = await execQuery(EmployeeModel.findOne({ employeeId: leave.employeeId }));
            } else if (leave.employee) {
                requesterEmp = await execQuery(EmployeeModel.findById(leave.employee));
            }
            if (requesterEmp?.reportingManager) {
                managerName = requesterEmp.reportingManager.trim();
                managerName = String(requesterEmp.reportingManager).trim().replace(/\s+/g, ' ');
            }
        } catch (err) {
            console.error('[AdminLeave] Error checking requester employee master:', err?.message || err);
            // If no manager name on leave record, check requester Employee master record
            if (!managerName) {
                try {
                    let requesterEmp = null;
                    if (leave.employeeRecordId) {
                        requesterEmp = await execQuery(EmployeeModel.findById(leave.employeeRecordId));
                    } else if (leave.employeeId) {
                        requesterEmp = await execQuery(EmployeeModel.findOne({ employeeId: leave.employeeId }));
                    } else if (leave.employee) {
                        requesterEmp = await execQuery(EmployeeModel.findById(leave.employee));
                    }
                    if (requesterEmp?.reportingManager) {
                        managerName = String(requesterEmp.reportingManager).trim().replace(/\s+/g, ' ');
                    }
                } catch (err) {
                    console.error('[AdminLeave] Error checking requester employee master:', err?.message || err);
                }
            }
            // If no manager name on leave record, check requester Employee master record
            if (!managerName) {
                try {
                    let requesterEmp = null;
                    if (leave.employeeRecordId) {
                        requesterEmp = await execQuery(EmployeeModel.findById(leave.employeeRecordId));
                    } else if (leave.employeeId) {
                        requesterEmp = await execQuery(EmployeeModel.findOne({ employeeId: leave.employeeId }));
                    } else if (leave.employee) {
                        requesterEmp = await execQuery(EmployeeModel.findById(leave.employee));
                    }
                    if (requesterEmp?.reportingManager) {
                        managerName = String(requesterEmp.reportingManager).trim().replace(/\s+/g, ' ');
                    }
                } catch (err) {
                    console.error('[AdminLeave] Error checking requester employee master:', err?.message || err);
                }
            }
            // If no manager name on leave record, check requester Employee master record
            if (!managerName) {
                try {
                    let requesterEmp = null;
                    if (leave.employeeRecordId) {
                        requesterEmp = await execQuery(EmployeeModel.findById(leave.employeeRecordId));
                    } else if (leave.employeeId) {
                        requesterEmp = await execQuery(EmployeeModel.findOne({ employeeId: leave.employeeId }));
                    } else if (leave.employee) {
                        requesterEmp = await execQuery(EmployeeModel.findById(leave.employee));
                    }
                    if (requesterEmp?.reportingManager) {
                        managerName = String(requesterEmp.reportingManager).trim().replace(/\s+/g, ' ');
                    }
                } catch (err) {
                    console.error('[AdminLeave] Error checking requester employee master:', err?.message || err);
                }
            }

            // 1. Direct email check in reportingManager field
            if (isValidEmail(managerName)) {
                return { email: managerName.toLowerCase(), name: managerName };
                return { recipient: { email: managerName.toLowerCase(), name: managerName }, errorReason: '' };
                // 1. Direct email check in reportingManager field
                if (isValidEmail(managerName)) {
                    return { recipient: { email: managerName.toLowerCase(), name: managerName }, errorReason: '' };
                }
                // 1. Direct email check in reportingManager field
                if (isValidEmail(managerName)) {
                    return { recipient: { email: managerName.toLowerCase(), name: managerName }, errorReason: '' };
                }
                // 1. Direct email check in reportingManager field
                if (isValidEmail(managerName)) {
                    return { recipient: { email: managerName.toLowerCase(), name: managerName }, errorReason: '' };
                }

                // 2. Resolve via managerName if provided
                if (managerName) {
                    if (managerName.includes('@')) {
                        return {
                            recipient: null,
                            errorReason: `Reporting manager email "${managerName}" is invalid or placeholder`,
                        };
                    }
                    // 2. Resolve via managerName if provided
                    if (managerName) {
                        if (managerName.includes('@')) {
                            return {
                                recipient: null,
                                errorReason: `Reporting manager email "${managerName}" is invalid or placeholder`,
                            };
                        }
                        // 2. Resolve via managerName if provided
                        if (managerName) {
                            if (managerName.includes('@')) {
                                return {
                                    recipient: null,
                                    errorReason: `Reporting manager email "${managerName}" is invalid or placeholder`,
                                };
                            }

                            // 2. Resolve via managerName if provided
                            if (managerName) {
                                if (managerName.includes('@')) {
                                    const regex = new RegExp(`^${escapeRegex(managerName)}$`, 'i');
                                    let matchedRecordWithInvalidEmail = false;
                                    const regex = new RegExp(`^${escapeRegex(managerName)}$`, 'i');
                                    let matchedRecordWithInvalidEmail = false;
                                    const regex = new RegExp(`^${escapeRegex(managerName)}$`, 'i');
                                    let matchedRecordWithInvalidEmail = false;

                                    // Check Employee collection
                                    try {
                                        const emp = await execQuery(EmployeeModel.findOne({ employeeName: regex }));
                                        if (emp) {
                                            if (isValidEmail(emp.emailId)) {
                                                return { recipient: { email: emp.emailId.trim().toLowerCase(), name: emp.employeeName }, errorReason: '' };
                                            }
                                            if (emp.emailId) matchedRecordWithInvalidEmail = true;
                                            // Check if user linked to this employee has email
                                            const userLinked = await execQuery(UserModel.findOne({
                                                $or: [{ employeeId: emp._id }, { username: regex }]
                                            }));
                                            if (isValidEmail(userLinked?.emailId)) {
                                                return { recipient: { email: userLinked.emailId.trim().toLowerCase(), name: emp.employeeName }, errorReason: '' };
                                            }
                                            if (userLinked) matchedRecordWithInvalidEmail = true;
                                            return {
                                                recipient: null,
                                                errorReason: `Reporting manager email "${managerName}" is invalid or placeholder`,
                                                errorReason: matchedRecordWithInvalidEmail
                                                    ? `Reporting manager "${managerName}" has a missing or invalid email address`
                                                    : `Reporting manager "${managerName}" has no email address configured`,
                                            };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving manager from Employee:', err?.message || err);
                                    }
                                    // Check Employee collection
                                    try {
                                        const emp = await execQuery(EmployeeModel.findOne({ employeeName: regex }));
                                        if (emp) {
                                            if (isValidEmail(emp.emailId)) {
                                                return { recipient: { email: emp.emailId.trim().toLowerCase(), name: emp.employeeName }, errorReason: '' };
                                            }
                                            if (emp.emailId) matchedRecordWithInvalidEmail = true;
                                            // Check if user linked to this employee has email
                                            const userLinked = await execQuery(UserModel.findOne({
                                                $or: [{ employeeId: emp._id }, { username: regex }]
                                            }));
                                            if (isValidEmail(userLinked?.emailId)) {
                                                return { recipient: { email: userLinked.emailId.trim().toLowerCase(), name: emp.employeeName }, errorReason: '' };
                                            }
                                            if (userLinked) matchedRecordWithInvalidEmail = true;
                                            return {
                                                recipient: null,
                                                errorReason: matchedRecordWithInvalidEmail
                                                    ? `Reporting manager "${managerName}" has a missing or invalid email address`
                                                    : `Reporting manager "${managerName}" has no email address configured`,
                                            };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving manager from Employee:', err?.message || err);
                                    }
                                    // Check Employee collection
                                    try {
                                        const emp = await execQuery(EmployeeModel.findOne({ employeeName: regex }));
                                        if (emp) {
                                            if (isValidEmail(emp.emailId)) {
                                                return { recipient: { email: emp.emailId.trim().toLowerCase(), name: emp.employeeName }, errorReason: '' };
                                            }
                                            if (emp.emailId) matchedRecordWithInvalidEmail = true;
                                            // Check if user linked to this employee has email
                                            const userLinked = await execQuery(UserModel.findOne({
                                                $or: [{ employeeId: emp._id }, { username: regex }]
                                            }));
                                            if (isValidEmail(userLinked?.emailId)) {
                                                return { recipient: { email: userLinked.emailId.trim().toLowerCase(), name: emp.employeeName }, errorReason: '' };
                                            }
                                            if (userLinked) matchedRecordWithInvalidEmail = true;
                                            return {
                                                recipient: null,
                                                errorReason: matchedRecordWithInvalidEmail
                                                    ? `Reporting manager "${managerName}" has a missing or invalid email address`
                                                    : `Reporting manager "${managerName}" has no email address configured`,
                                            };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving manager from Employee:', err?.message || err);
                                    }

                                    const regex = new RegExp(`^${escapeRegex(managerName)}$`, 'i');
                                    let matchedRecordWithInvalidEmail = false;

                                    // Check Employee collection
                                    try {
                                        const emp = await execQuery(EmployeeModel.findOne({ employeeName: regex }));
                                        if (emp) {
                                            if (isValidEmail(emp.emailId)) {
                                                return { email: emp.emailId.trim().toLowerCase(), name: emp.employeeName };
                                                return { recipient: { email: emp.emailId.trim().toLowerCase(), name: emp.employeeName }, errorReason: '' };
                                            }
                                            if (emp.emailId) matchedRecordWithInvalidEmail = true;
                                            // Check if user linked to this employee has email
                                            const userLinked = await execQuery(UserModel.findOne({
                                                $or: [{ employeeId: emp._id }, { username: regex }]
                                            }));
                                            if (isValidEmail(userLinked?.emailId)) {
                                                return { email: userLinked.emailId.trim().toLowerCase(), name: emp.employeeName };
                                                return { recipient: { email: userLinked.emailId.trim().toLowerCase(), name: emp.employeeName }, errorReason: '' };
                                            }
                                            if (userLinked) matchedRecordWithInvalidEmail = true;
                                            return {
                                                recipient: null,
                                                errorReason: matchedRecordWithInvalidEmail
                                                    ? `Reporting manager "${managerName}" has a missing or invalid email address`
                                                    : `Reporting manager "${managerName}" has no email address configured`,
                                            };
                                            // Check User collection directly
                                            try {
                                                const user = await execQuery(UserModel.findOne({
                                                    $or: [{ username: regex }, { emailId: regex }]
                                                }));
                                                if (user) {
                                                    if (isValidEmail(user.emailId)) {
                                                        return { recipient: { email: user.emailId.trim().toLowerCase(), name: user.username || managerName }, errorReason: '' };
                                                    }
                                                } catch (err) {
                                                    console.error('[AdminLeave] Error resolving manager from Employee:', err?.message || err);
                                                }

                                                // Check User collection directly
                                                try {
                                                    const user = await execQuery(UserModel.findOne({ username: regex }));
                                                    if (isValidEmail(user?.emailId)) {
                                                        return { email: user.emailId.trim().toLowerCase(), name: user.username };
                                                        const user = await execQuery(UserModel.findOne({
                                                            $or: [{ username: regex }, { emailId: regex }]
                                                        }));
                                                        if (user) {
                                                            if (isValidEmail(user.emailId)) {
                                                                return { recipient: { email: user.emailId.trim().toLowerCase(), name: user.username || managerName }, errorReason: '' };
                                                            }
                                                            return {
                                                                recipient: null,
                                                                errorReason: `Reporting manager "${managerName}" has a missing or invalid email address`,
                                                            };
                                                        }
                                                    } catch (err) {
                                                        console.error('[AdminLeave] Error resolving manager from User:', err?.message || err);
                                                    }

                                                    // When a manager name was explicitly specified but has no resolvable email,
                                                    // do NOT send to someone else! Return null for safe error handling.
                                                    return null;
                                                    return {
                                                        recipient: null,
                                                        errorReason: `Manager email could not be resolved for "${managerName}"`,
                                                        errorReason: `Reporting manager "${managerName}" has a missing or invalid email address`,
                                                    };
                                                }
        // Check User collection directly
        try {
                                                    const user = await execQuery(UserModel.findOne({
                                                        $or: [{ username: regex }, { emailId: regex }]
                                                    }));
                                                    if (user) {
                                                        if (isValidEmail(user.emailId)) {
                                                            return { recipient: { email: user.emailId.trim().toLowerCase(), name: user.username || managerName }, errorReason: '' };
                                                        }
                                                        return {
                                                            recipient: null,
                                                            errorReason: `Reporting manager "${managerName}" has a missing or invalid email address`,
                                                        };
                                                    }
                                                } catch (err) {
                                                    console.error('[AdminLeave] Error resolving manager from User:', err?.message || err);
                                                }
                                                console.error('[AdminLeave] Error resolving manager from User:', err?.message || err);
                                            }
            const user = await execQuery(UserModel.findOne({
                                                $or: [{ username: regex }, { emailId: regex }]
                                            }));
                                            if (user) {
                                                if (isValidEmail(user.emailId)) {
                                                    return { recipient: { email: user.emailId.trim().toLowerCase(), name: user.username || managerName }, errorReason: '' };
                                                }
                                                return {
                                                    recipient: null,
                                                    errorReason: `Reporting manager "${managerName}" has a missing or invalid email address`,
                                                };
                                            }
                                        } catch (err) {
                                            console.error('[AdminLeave] Error resolving manager from User:', err?.message || err);
                                        }

                                        // When a manager name was explicitly specified but has no resolvable email,
                                        // do NOT send to someone else! Return null for safe error handling.
                                        return {
                                            recipient: null,
                                            errorReason: `Manager email could not be resolved for "${managerName}"`,
                                        };
                                    }
                                        // When a manager name was explicitly specified but has no resolvable email,
                                        // do NOT send to someone else! Return null for safe error handling.
                                        return {
                                        recipient: null,
                                        errorReason: `Manager email could not be resolved for "${managerName}"`,
                                    };
                                }
                                // When a manager name was explicitly specified but has no resolvable email,
                                // do NOT send to someone else! Return null for safe error handling.
                                return {
                                    recipient: null,
                                    errorReason: `Manager email could not be resolved for "${managerName}"`,
                                };
                            }

                            // 3. If no manager was assigned, use the existing approval hierarchy fallback for Admin leaves: Authorize Users
                            try {
                                const authUsers = await execQuery(UserModel.find({ role: 'authorize_user' }, 'emailId username'));
                                if (Array.isArray(authUsers)) {
                                    for (const u of authUsers) {
                                        if (isValidEmail(u.emailId)) {
                                            return { email: u.emailId.trim().toLowerCase(), name: u.username || 'Reporting Manager' };
                                            return { recipient: { email: u.emailId.trim().toLowerCase(), name: u.username || 'Reporting Manager' }, errorReason: '' };
                                        }
                                    }
                                    const authUsers = await execQuery(UserModel.find({ role: 'authorize_user' }, 'emailId username'));
                                    if (Array.isArray(authUsers)) {
                                        for (const u of authUsers) {
                                            if (isValidEmail(u.emailId)) {
                                                return { recipient: { email: u.emailId.trim().toLowerCase(), name: u.username || 'Reporting Manager' }, errorReason: '' };
                                            }
                                        } catch (err) {
                                            console.error('[AdminLeave] Error fetching authorize_users:', err?.message || err);
                                        }
                                    }
                                } catch (err) {
                                    console.error('[AdminLeave] Error fetching authorize_users:', err?.message || err);
                                }
                                // 3. If no manager was assigned, use the existing approval hierarchy fallback for Admin leaves: Authorize Users
                                try {
                                    const authUsers = await execQuery(UserModel.find({ role: 'authorize_user' }, 'emailId username'));
                                    if (Array.isArray(authUsers)) {
                                        for (const u of authUsers) {
                                            if (isValidEmail(u.emailId)) {
                                                return { recipient: { email: u.emailId.trim().toLowerCase(), name: u.username || 'Reporting Manager' }, errorReason: '' };
                                            }
                                        }
                                    }
                                } catch (err) {
                                    console.error('[AdminLeave] Error fetching authorize_users:', err?.message || err);
                                }
                                // 3. If no manager was assigned, use the existing approval hierarchy fallback for Admin leaves: Authorize Users
                                try {
                                    const authUsers = await execQuery(UserModel.find({ role: 'authorize_user' }, 'emailId username'));
                                    if (Array.isArray(authUsers)) {
                                        for (const u of authUsers) {
                                            if (isValidEmail(u.emailId)) {
                                                return { recipient: { email: u.emailId.trim().toLowerCase(), name: u.username || 'Reporting Manager' }, errorReason: '' };
                                            }
                                        }
                                    }
                                } catch (err) {
                                    console.error('[AdminLeave] Error fetching authorize_users:', err?.message || err);
                                }

                                // 4. Configured pending leave recipients fallback
                                try {
                                    const recipients = getPendingLeaveRecipients();
                                    if (recipients.length > 0 && isValidEmail(recipients[0])) {
                                        return { email: recipients[0].toLowerCase(), name: 'Reporting Manager' };
                                        return { recipient: { email: recipients[0].toLowerCase(), name: 'Reporting Manager' }, errorReason: '' };
                                    }
                                } catch (_) { }
                                // 4. Configured pending leave recipients fallback
                                try {
                                    const recipients = getPendingLeaveRecipients();
                                    if (recipients.length > 0 && isValidEmail(recipients[0])) {
                                        return { recipient: { email: recipients[0].toLowerCase(), name: 'Reporting Manager' }, errorReason: '' };
                                    }
                                } catch (_) { }
                                // 4. Configured pending leave recipients fallback
                                try {
                                    const recipients = getPendingLeaveRecipients();
                                    if (recipients.length > 0 && isValidEmail(recipients[0])) {
                                        return { recipient: { email: recipients[0].toLowerCase(), name: 'Reporting Manager' }, errorReason: '' };
                                    }
                                } catch (_) { }

                                return null;
                                return { recipient: null, errorReason: 'Manager email could not be resolved' };
                                // 4. Configured pending leave recipients fallback
                                try {
                                    const recipients = getPendingLeaveRecipients();
                                    if (recipients.length > 0 && isValidEmail(recipients[0])) {
                                        return { recipient: { email: recipients[0].toLowerCase(), name: 'Reporting Manager' }, errorReason: '' };
                                    }
                                } catch (_) { }
                                return { recipient: null, errorReason: 'Manager email could not be resolved' };
                            }
    return { recipient: null, errorReason: 'Manager email could not be resolved' };
                        }

                        return { recipient: null, errorReason: 'Manager email could not be resolved' };
                    }
                    async function resolveManagerRecipient(leave, models = {}) {
                        const { recipient } = await resolveManagerRecipientWithMeta(leave, models);
                        return recipient;
                    }
                    async function resolveManagerRecipient(leave, models = {}) {
                        const { recipient } = await resolveManagerRecipientWithMeta(leave, models);
                        return recipient;
                    }

                    async function resolveManagerRecipient(leave, models = {}) {
                        const { recipient } = await resolveManagerRecipientWithMeta(leave, models);
                        return recipient;
                    }
                    /**
                     * Dynamically resolves the original requesting Admin's email and name.
                     */
                    async function resolveAdminRequesterRecipient(leave, { EmployeeModel = Employee, UserModel = User } = {}) {
                        if (!leave) return null;
                        /**
                         * Dynamically resolves the original requesting Admin's email and name.
                         */
                        async function resolveAdminRequesterRecipient(leave, { EmployeeModel = Employee, UserModel = User } = {}) {
                            if (!leave) return null;

                            /**
                             * Dynamically resolves the original requesting Admin's email and name.
                             */
                            async function resolveAdminRequesterRecipient(leave, { EmployeeModel = Employee, UserModel = User } = {}) {
                                if (!leave) return null;
                                // 1. Explicitly recorded submittedByUser
                                if (leave.submittedByUser) {
                                    try {
                                        const user = await execQuery(UserModel.findById(leave.submittedByUser));
                                        if (isValidEmail(user?.emailId)) {
                                            return { email: user.emailId.trim().toLowerCase(), name: user.username };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving submittedByUser:', err?.message || err);
                                    }
                                }
                                // 1. Explicitly recorded submittedByUser
                                if (leave.submittedByUser) {
                                    try {
                                        const user = await execQuery(UserModel.findById(leave.submittedByUser));
                                        if (isValidEmail(user?.emailId)) {
                                            return { email: user.emailId.trim().toLowerCase(), name: user.username };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving submittedByUser:', err?.message || err);
                                    }
                                }

                                // 1. Explicitly recorded submittedByUser
                                if (leave.submittedByUser) {
                                    try {
                                        const user = await execQuery(UserModel.findById(leave.submittedByUser));
                                        if (isValidEmail(user?.emailId)) {
                                            return { email: user.emailId.trim().toLowerCase(), name: user.username };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving submittedByUser:', err?.message || err);
                                    }
                                }
                                // 2. Owner User record (leave.employee may reference User)
                                if (leave.employee) {
                                    try {
                                        const user = await execQuery(UserModel.findById(leave.employee));
                                        if (isValidEmail(user?.emailId)) {
                                            return { email: user.emailId.trim().toLowerCase(), name: user.username };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving owner User:', err?.message || err);
                                    }
                                }
                                // 2. Owner User record (leave.employee may reference User)
                                if (leave.employee) {
                                    try {
                                        const user = await execQuery(UserModel.findById(leave.employee));
                                        if (isValidEmail(user?.emailId)) {
                                            return { email: user.emailId.trim().toLowerCase(), name: user.username };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving owner User:', err?.message || err);
                                    }
                                }

                                // 2. Owner User record (leave.employee may reference User)
                                if (leave.employee) {
                                    try {
                                        const user = await execQuery(UserModel.findById(leave.employee));
                                        if (isValidEmail(user?.emailId)) {
                                            return { email: user.emailId.trim().toLowerCase(), name: user.username };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving owner User:', err?.message || err);
                                    }
                                }
                                // 3. User from status change history or changedByUser
                                const historyUserId = leave.statusChangeHistory?.[0]?.changedByUser || leave.changedByUser;
                                if (historyUserId) {
                                    try {
                                        const user = await execQuery(UserModel.findById(historyUserId));
                                        if (isValidEmail(user?.emailId)) {
                                            return { email: user.emailId.trim().toLowerCase(), name: user.username };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving history user:', err?.message || err);
                                    }
                                }
                                // 3. User from status change history or changedByUser
                                const historyUserId = leave.statusChangeHistory?.[0]?.changedByUser || leave.changedByUser;
                                if (historyUserId) {
                                    try {
                                        const user = await execQuery(UserModel.findById(historyUserId));
                                        if (isValidEmail(user?.emailId)) {
                                            return { email: user.emailId.trim().toLowerCase(), name: user.username };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving history user:', err?.message || err);
                                    }
                                }

                                // 3. User from status change history or changedByUser
                                const historyUserId = leave.statusChangeHistory?.[0]?.changedByUser || leave.changedByUser;
                                if (historyUserId) {
                                    try {
                                        const user = await execQuery(UserModel.findById(historyUserId));
                                        if (isValidEmail(user?.emailId)) {
                                            return { email: user.emailId.trim().toLowerCase(), name: user.username };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving history user:', err?.message || err);
                                    }
                                }
                                // 4. Employee record email
                                try {
                                    let emp = null;
                                    if (leave.employeeRecordId) {
                                        emp = await execQuery(EmployeeModel.findById(leave.employeeRecordId));
                                    } else if (leave.employeeId) {
                                        emp = await execQuery(EmployeeModel.findOne({ employeeId: leave.employeeId }));
                                    }
                                    if (isValidEmail(emp?.emailId)) {
                                        return { email: emp.emailId.trim().toLowerCase(), name: emp.employeeName };
                                    }
                                } catch (err) {
                                    console.error('[AdminLeave] Error resolving employee record email:', err?.message || err);
                                }
                                // 4. Employee record email
                                try {
                                    let emp = null;
                                    if (leave.employeeRecordId) {
                                        emp = await execQuery(EmployeeModel.findById(leave.employeeRecordId));
                                    } else if (leave.employeeId) {
                                        emp = await execQuery(EmployeeModel.findOne({ employeeId: leave.employeeId }));
                                    }
                                    if (isValidEmail(emp?.emailId)) {
                                        return { email: emp.emailId.trim().toLowerCase(), name: emp.employeeName };
                                    }
                                } catch (err) {
                                    console.error('[AdminLeave] Error resolving employee record email:', err?.message || err);
                                }

                                // 4. Employee record email
                                try {
                                    let emp = null;
                                    if (leave.employeeRecordId) {
                                        emp = await execQuery(EmployeeModel.findById(leave.employeeRecordId));
                                    } else if (leave.employeeId) {
                                        emp = await execQuery(EmployeeModel.findOne({ employeeId: leave.employeeId }));
                                    }
                                    if (isValidEmail(emp?.emailId)) {
                                        return { email: emp.emailId.trim().toLowerCase(), name: emp.employeeName };
                                    }
                                } catch (err) {
                                    console.error('[AdminLeave] Error resolving employee record email:', err?.message || err);
                                }
                                // 5. User lookup by employeeName with role admin
                                if (leave.employeeName) {
                                    try {
                                        const regex = new RegExp(`^${escapeRegex(leave.employeeName.trim())}$`, 'i');
                                        const adminUser = await execQuery(UserModel.findOne({ username: regex, role: 'admin' }));
                                        if (isValidEmail(adminUser?.emailId)) {
                                            return { email: adminUser.emailId.trim().toLowerCase(), name: adminUser.username };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving admin by username:', err?.message || err);
                                    }
                                }
                                // 5. User lookup by employeeName with role admin
                                if (leave.employeeName) {
                                    try {
                                        const regex = new RegExp(`^${escapeRegex(leave.employeeName.trim())}$`, 'i');
                                        const adminUser = await execQuery(UserModel.findOne({ username: regex, role: 'admin' }));
                                        if (isValidEmail(adminUser?.emailId)) {
                                            return { email: adminUser.emailId.trim().toLowerCase(), name: adminUser.username };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving admin by username:', err?.message || err);
                                    }
                                }

                                // 5. User lookup by employeeName with role admin
                                if (leave.employeeName) {
                                    try {
                                        const regex = new RegExp(`^${escapeRegex(leave.employeeName.trim())}$`, 'i');
                                        const adminUser = await execQuery(UserModel.findOne({ username: regex, role: 'admin' }));
                                        if (isValidEmail(adminUser?.emailId)) {
                                            return { email: adminUser.emailId.trim().toLowerCase(), name: adminUser.username };
                                        }
                                    } catch (err) {
                                        console.error('[AdminLeave] Error resolving admin by username:', err?.message || err);
                                    }
                                }
                                return null;
                            }
                            return null;
                        }

                        return null;
                    }
                    /** Subject + HTML for Admin Leave Request Submission -> Email Manager */
                    function buildAdminLeaveSubmissionEmail(leave, managerName = '') {
                        const adminName = leave?.employeeName || 'Admin User';
                        const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || '';
                        const leaveId = String(leave?._id || '');
                        const link = leaveManagementUrl();
                        /** Subject + HTML for Admin Leave Request Submission -> Email Manager */
                        function buildAdminLeaveSubmissionEmail(leave, managerName = '') {
                            const adminName = leave?.employeeName || 'Admin User';
                            const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || '';
                            const leaveId = String(leave?._id || '');
                            const link = leaveManagementUrl();

                            /** Subject + HTML for Admin Leave Request Submission -> Email Manager */
                            function buildAdminLeaveSubmissionEmail(leave, managerName = '') {
                                const adminName = leave?.employeeName || 'Admin User';
                                const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || '';
                                const leaveId = String(leave?._id || '');
                                const link = leaveManagementUrl();
                                const rows = [
                                    ['Admin / Employee Name', adminName],
                                    ['Employee ID', employeeCode || 'N/A'],
                                    ['Department', leave?.department || 'N/A'],
                                    ['Leave Type', leave?.leaveType || 'N/A'],
                                    ['Leave Start Date', formatDate(leave?.startDate)],
                                    ['Leave End Date', formatDate(leave?.endDate)],
                                    ['Number of Leave Days', leaveDaysLabel(leave)],
                                    ['Reason for Leave', leave?.reason || 'N/A'],
                                    ['Assigned Manager', managerName || leave?.reportingManager || 'N/A'],
                                    ['Current Status', 'Pending Approval'],
                                    ['Request Reference ID', leaveId || 'N/A'],
                                    ['Applied On', formatDate(leave?.appliedOn || leave?.createdAt || new Date())],
                                ];
                                const rows = [
                                    ['Admin / Employee Name', adminName],
                                    ['Employee ID', employeeCode || 'N/A'],
                                    ['Department', leave?.department || 'N/A'],
                                    ['Leave Type', leave?.leaveType || 'N/A'],
                                    ['Leave Start Date', formatDate(leave?.startDate)],
                                    ['Leave End Date', formatDate(leave?.endDate)],
                                    ['Number of Leave Days', leaveDaysLabel(leave)],
                                    ['Reason for Leave', leave?.reason || 'N/A'],
                                    ['Assigned Manager', managerName || leave?.reportingManager || 'N/A'],
                                    ['Current Status', 'Pending Approval'],
                                    ['Request Reference ID', leaveId || 'N/A'],
                                    ['Applied On', formatDate(leave?.appliedOn || leave?.createdAt || new Date())],
                                ];

                                const rows = [
                                    ['Admin / Employee Name', adminName],
                                    ['Employee ID', employeeCode || 'N/A'],
                                    ['Department', leave?.department || 'N/A'],
                                    ['Leave Type', leave?.leaveType || 'N/A'],
                                    ['Leave Start Date', formatDate(leave?.startDate)],
                                    ['Leave End Date', formatDate(leave?.endDate)],
                                    ['Number of Leave Days', leaveDaysLabel(leave)],
                                    ['Reason for Leave', leave?.reason || 'N/A'],
                                    ['Assigned Manager', managerName || leave?.reportingManager || 'N/A'],
                                    ['Current Status', 'Pending Approval'],
                                    ['Request Reference ID', leaveId || 'N/A'],
                                    ['Applied On', formatDate(leave?.appliedOn || leave?.createdAt || new Date())],
                                ];

                                const rowsHtml = rows
                                    .map(
                                        ([label, value]) => `
    const rowsHtml = rows
        .map(
            ([label, value]) => `
                                            < tr >
                                            <tr>
                                                <td style="padding: 7px 12px 7px 0; color: #555; white-space: nowrap; vertical-align: top;"><strong>${escapeHtml(label)}:</strong></td>
                                                <td style="padding: 7px 0; color: #111;">${escapeHtml(value)}</td>
                                            </tr > `
                                            )
                                            .join('');
                </tr>`
                                    )
                                    .join('');

                                const buttonHtml = link
                                    ? `< p style = "margin-top: 24px;" >
    const buttonHtml = link
                                            ? `< p style = "margin-top: 24px;" >
        ? `<p style="margin-top: 24px;">
                <a href="${escapeHtml(link)}" style="background: #1a73e8; color: #ffffff; padding: 11px 20px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">View Leave Request</a>
           </p>
           <p style="font-size: 12px; color: #777;">Please sign in to the Sonashi HRMS to review, approve, or reject this request.</p>`
                                        : `<p style="margin-top: 20px; color: #555;">Please sign in to Sonashi HRMS Leave Management to review, approve, or reject this request.</p>`;
        : `<p style="margin-top: 20px; color: #555;">Please sign in to Sonashi HRMS Leave Management to review, approve, or reject this request.</p>`;

                                const html = `
    const html = `
                                    < div style = "font-family: Arial, sans-serif; padding: 24px; max-width: 600px; border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff;" >
                                        <div style="font-family: Arial, sans-serif; padding: 24px; max-width: 600px; border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff;">
                                            <div style="border-bottom: 2px solid #1a73e8; padding-bottom: 12px; margin-bottom: 16px;">
                                                <h2 style="color: #1a73e8; margin: 0; font-size: 20px;">Admin Leave Request – Action Required</h2>
                                            </div>
                                            <p style="color: #333; font-size: 14px; line-height: 1.5;">
                                                A new leave request submitted by Admin <strong>${escapeHtml(adminName)}</strong> requires your review and approval.
                                            </p>
                                            <table style="border-collapse: collapse; font-size: 14px; width: 100%; margin: 16px 0;">
                                                ${rowsHtml}
                                            </table>
                                            ${buttonHtml}
                                            <div style="margin-top: 28px; padding-top: 12px; border-top: 1px solid #edf2f7; font-size: 11px; color: #a0aec0;">
                                                This is an automated notification from the Sonashi HRMS system.
                                            </div>
                                        </div >
                                `;
            ${buttonHtml}
            <div style="margin-top: 28px; padding-top: 12px; border-top: 1px solid #edf2f7; font-size: 11px; color: #a0aec0;">
                This is an automated notification from the Sonashi HRMS system.
            </div>
        </div>
    `;

                                const subject = `Pending Leave Approval: Admin Request – ${adminName}${employeeCode ? ` (${employeeCode})` : ''} `;
                                return { subject, html };
                            }
                            const subject = `Pending Leave Approval: Admin Request – ${adminName}${employeeCode ? ` (${employeeCode})` : ''} `;
                            const subject = `Pending Leave Approval: Admin Request – ${adminName}${employeeCode ? ` (${employeeCode})` : ''}`;
                            return { subject, html };
                        }

                        /** Subject + HTML for Manager Approves -> Email Admin */
                        function buildAdminLeaveApprovedEmail(leave, { managerName = '', remarks = '' } = {}) {
                            const adminName = leave?.employeeName || 'Admin User';
                            const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || '';
                            const leaveId = String(leave?._id || '');
                            const link = leaveManagementUrl();
                            /** Subject + HTML for Manager Approves -> Email Admin */
                            function buildAdminLeaveApprovedEmail(leave, { managerName = '', remarks = '' } = {}) {
                                const adminName = leave?.employeeName || 'Admin User';
                                const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || '';
                                const leaveId = String(leave?._id || '');
                                const link = leaveManagementUrl();

                                const rows = [
                                    ['Admin / Employee Name', adminName],
                                    ['Employee ID', employeeCode || 'N/A'],
                                    ['Leave Type', leave?.leaveType || 'N/A'],
                                    ['Leave Period', `${formatDate(leave?.startDate)} to ${formatDate(leave?.endDate)} `],
                                    ['Number of Leave Days', leaveDaysLabel(leave)],
                                    ['Approval Status', 'Approved'],
                                    ['Approved By', managerName || 'Reporting Manager'],
                                    ['Remarks / Notes', remarks || 'Leave request approved'],
                                    ['Request Reference ID', leaveId || 'N/A'],
                                    ['Decision Date', formatDate(new Date())],
                                ];
                                const rows = [
                                    ['Admin / Employee Name', adminName],
                                    ['Employee ID', employeeCode || 'N/A'],
                                    ['Leave Type', leave?.leaveType || 'N/A'],
                                    ['Leave Period', `${formatDate(leave?.startDate)} to ${formatDate(leave?.endDate)} `],
                                    ['Leave Period', `${formatDate(leave?.startDate)} to ${formatDate(leave?.endDate)}`],
                                    ['Number of Leave Days', leaveDaysLabel(leave)],
                                    ['Approval Status', 'Approved'],
                                    ['Approved By', managerName || 'Reporting Manager'],
                                    ['Remarks / Notes', remarks || 'Leave request approved'],
                                    ['Request Reference ID', leaveId || 'N/A'],
                                    ['Decision Date', formatDate(new Date())],
                                ];

                                const rowsHtml = rows
                                    .map(
                                        ([label, value]) => `
                                        const rowsHtml = rows
                                            .map(
                                                ([label, value]) => `
    const rowsHtml = rows
                                    .map(
                                        ([label, value]) => `
                <tr>
                    <td style="padding: 7px 12px 7px 0; color: #555; white-space: nowrap; vertical-align: top;"><strong>${escapeHtml(label)}:</strong></td>
                    <td style="padding: 7px 0; color: #111;">${escapeHtml(value)}</td>
                </tr>`
                                    )
                                    .join('');
        )
        .join('');

                                const buttonHtml = link
                                    ? `<p style="margin-top: 24px;">
    const buttonHtml = link
        ? `< p style = "margin-top: 24px;" >
                                        <a href="${escapeHtml(link)}" style="background: #16a34a; color: #ffffff; padding: 11px 20px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">View Leave Details</a>
           </p > `
                                            : '';
        ? `< p style = "margin-top: 24px;" >
                                    <a href="${escapeHtml(link)}" style="background: #16a34a; color: #ffffff; padding: 11px 20px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">View Leave Details</a>
           </p > `
        : '';

                                        const html = `
                                const html = `
    const html = `
                                    < div style = "font-family: Arial, sans-serif; padding: 24px; max-width: 600px; border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff;" >
            <div style="border-bottom: 2px solid #16a34a; padding-bottom: 12px; margin-bottom: 16px;">
                <h2 style="color: #16a34a; margin: 0; font-size: 20px;">Leave Request Approved</h2>
            </div>
            <p style="color: #333; font-size: 14px; line-height: 1.5;">
                Dear <strong>${escapeHtml(adminName)}</strong>, your leave request has been <strong>approved</strong> by ${escapeHtml(managerName || 'your Reporting Manager')}.
            </p>
            <table style="border-collapse: collapse; font-size: 14px; width: 100%; margin: 16px 0;">
                ${rowsHtml}
            </table>
            ${ buttonHtml }
                                <div style="margin-top: 28px; padding-top: 12px; border-top: 1px solid #edf2f7; font-size: 11px; color: #a0aec0;">
                                    This is an automated notification from the Sonashi HRMS system.
                                </div>
        </div >
                                    `;

                                        const subject = `Leave Request Approved – ${ adminName } (${ formatDate(leave?.startDate) } to ${ formatDate(leave?.endDate) })`;
                                        return { subject, html };
                                    }
                                    const subject = `Leave Request Approved – ${ adminName } (${ formatDate(leave?.startDate) } to ${ formatDate(leave?.endDate) })`;
                                    return { subject, html };
                                }
    const subject = `Leave Request Approved – ${ adminName } (${ formatDate(leave?.startDate) } to ${ formatDate(leave?.endDate) })`;
    return { subject, html };
}

                                /** Subject + HTML for Manager Rejects -> Email Admin */
                                function buildAdminLeaveRejectedEmail(leave, { managerName = '', remarks = '' } = {}) {
                                    const adminName = leave?.employeeName || 'Admin User';
                                    const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || '';
                                    const leaveId = String(leave?._id || '');
                                    const link = leaveManagementUrl();
                                    /** Subject + HTML for Manager Rejects -> Email Admin */
                                    function buildAdminLeaveRejectedEmail(leave, { managerName = '', remarks = '' } = {}) {
                                        const adminName = leave?.employeeName || 'Admin User';
                                        const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || '';
                                        const leaveId = String(leave?._id || '');
                                        const link = leaveManagementUrl();
/** Subject + HTML for Manager Rejects -> Email Admin */
function buildAdminLeaveRejectedEmail(leave, { managerName = '', remarks = '' } = {}) {
    const adminName = leave?.employeeName || 'Admin User';
    const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || '';
    const leaveId = String(leave?._id || '');
    const link = leaveManagementUrl();

                                        const rows = [
                                            ['Admin / Employee Name', adminName],
                                            ['Employee ID', employeeCode || 'N/A'],
                                            ['Leave Type', leave?.leaveType || 'N/A'],
                                            ['Leave Period', `${ formatDate(leave?.startDate) } to ${ formatDate(leave?.endDate) } `],
                                            ['Number of Leave Days', leaveDaysLabel(leave)],
                                            ['Decision Status', 'Rejected'],
                                            ['Rejected By', managerName || 'Reporting Manager'],
                                            ['Reason / Remarks', remarks || 'Leave request rejected'],
                                            ['Request Reference ID', leaveId || 'N/A'],
                                            ['Decision Date', formatDate(new Date())],
                                        ];
                                        const rows = [
                                            ['Admin / Employee Name', adminName],
                                            ['Employee ID', employeeCode || 'N/A'],
                                            ['Leave Type', leave?.leaveType || 'N/A'],
                                            ['Leave Period', `${ formatDate(leave?.startDate) } to ${ formatDate(leave?.endDate) } `],
                                            ['Number of Leave Days', leaveDaysLabel(leave)],
                                            ['Decision Status', 'Rejected'],
                                            ['Rejected By', managerName || 'Reporting Manager'],
                                            ['Reason / Remarks', remarks || 'Leave request rejected'],
                                            ['Request Reference ID', leaveId || 'N/A'],
                                            ['Decision Date', formatDate(new Date())],
                                        ];
    const rows = [
        ['Admin / Employee Name', adminName],
        ['Employee ID', employeeCode || 'N/A'],
        ['Leave Type', leave?.leaveType || 'N/A'],
        ['Leave Period', `${ formatDate(leave?.startDate) } to ${ formatDate(leave?.endDate) } `],
        ['Number of Leave Days', leaveDaysLabel(leave)],
        ['Decision Status', 'Rejected'],
        ['Rejected By', managerName || 'Reporting Manager'],
        ['Reason / Remarks', remarks || 'Leave request rejected'],
        ['Request Reference ID', leaveId || 'N/A'],
        ['Decision Date', formatDate(new Date())],
    ];

                                        const rowsHtml = rows
                                            .map(
                                                ([label, value]) => `
                                const rowsHtml = rows
                                    .map(
                                        ([label, value]) => `
                                                    < tr >
                <tr>
                    <td style="padding: 7px 12px 7px 0; color: #555; white-space: nowrap; vertical-align: top;"><strong>${escapeHtml(label)}:</strong></td>
                    <td style="padding: 7px 0; color: #111;">${escapeHtml(value)}</td>
                </tr > `
                                    )
                                    .join('');
                </tr > `
        )
        .join('');

                                        const buttonHtml = link
                                            ? `< p style = "margin-top: 24px;" >
    const buttonHtml = link
                                    ? `<p style="margin-top: 24px;">
        ? `< p style = "margin-top: 24px;" >
                                        <a href="${escapeHtml(link)}" style="background: #dc2626; color: #ffffff; padding: 11px 20px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">View Leave Details</a>
           </p > `
                                            : '';
        : '';

                                        const html = `
                                const html = `
                                            < div style = "font-family: Arial, sans-serif; padding: 24px; max-width: 600px; border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff;" >
        <div style="font-family: Arial, sans-serif; padding: 24px; max-width: 600px; border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff;">
            <div style="border-bottom: 2px solid #dc2626; padding-bottom: 12px; margin-bottom: 16px;">
                <h2 style="color: #dc2626; margin: 0; font-size: 20px;">Leave Request Rejected</h2>
            </div>
            <p style="color: #333; font-size: 14px; line-height: 1.5;">
                Dear <strong>${escapeHtml(adminName)}</strong>, your leave request has been <strong>rejected</strong> by ${escapeHtml(managerName || 'your Reporting Manager')}.
            </p>
            <table style="border-collapse: collapse; font-size: 14px; width: 100%; margin: 16px 0;">
                ${rowsHtml}
            </table>
            ${buttonHtml}
                                        <div style="margin-top: 28px; padding-top: 12px; border-top: 1px solid #edf2f7; font-size: 11px; color: #a0aec0;">
                                            This is an automated notification from the Sonashi HRMS system.
                                        </div>
        </div >
                                            `;
            ${ buttonHtml }
                                <div style="margin-top: 28px; padding-top: 12px; border-top: 1px solid #edf2f7; font-size: 11px; color: #a0aec0;">
                                    This is an automated notification from the Sonashi HRMS system.
                                </div>
        </div >
                                    `;

                                        const subject = `Leave Request Rejected – ${ adminName } (${ formatDate(leave?.startDate) } to ${ formatDate(leave?.endDate) })`;
                                        return { subject, html };
                                    }
    const subject = `Leave Request Rejected – ${ adminName } (${ formatDate(leave?.startDate) } to ${ formatDate(leave?.endDate) })`;
    const subject = `Leave Request Rejected – ${ adminName } (${ formatDate(leave?.startDate) } to ${ formatDate(leave?.endDate) })`;
    return { subject, html };
}

                                    /**
                                     * Sends notification to the assigned Reporting Manager when an Admin submits a leave request.
                                     * - Idempotent: Skips if submissionEmailSent is true.
                                     * - Non-throwing: Catches and logs errors without reverting DB operations.
                                     */
                                    async function sendAdminLeaveSubmittedEmail(leave, options = {}) {
                                        const leaveId = String(leave?._id || '');
                                        if (!leave) return { skipped: 'no_leave' };
                                        async function sendAdminLeaveSubmittedEmail(leave, options = {}) {
                                            const leaveId = String(leave?._id || '');
                                            if (!leave) return { skipped: 'no_leave' };
/**
 * Sends notification to the assigned Reporting Manager when an Admin submits a leave request.
 * - Idempotent: Skips if submissionEmailSent is true (unless coordinating an extra distinct recipient).
 * - Non-throwing: Catches and logs errors without reverting DB operations.
 */
async function sendAdminLeaveSubmittedEmail(leave, options = {}) {
    const leaveId = String(leave?._id || '');
    if (!leave) return { skipped: 'no_leave' };

                                            // Duplicate check
                                            if (leave.adminLeaveNotifications?.submissionEmailSent) {
                                                const existingRecipients = Array.isArray(options.existingRecipients)
                                                    ? options.existingRecipients.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)
                                                    : [];
                                                const existingRecipients = Array.isArray(options.existingRecipients)
                                                    ? options.existingRecipients.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)
                                                    : [];
    const existingRecipients = Array.isArray(options.existingRecipients)
        ? options.existingRecipients.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)
        : [];

                                                // Duplicate check (unless explicitly coordinating additional distinct recipient)
                                                if (!options.allowAdditionalRecipient && leave.adminLeaveNotifications?.submissionEmailSent) {
                                                    console.log(`[AdminLeave] Submission email already sent for ${ leaveId }.Skipping duplicate.`);
                                                    return { skipped: 'already_sent' };
                                                }
                                                // Duplicate check (unless explicitly coordinating additional distinct recipient)
                                                if (!options.allowAdditionalRecipient && leave.adminLeaveNotifications?.submissionEmailSent) {
                                                    console.log(`[AdminLeave] Submission email already sent for ${ leaveId }.Skipping duplicate.`);
                                                    return { skipped: 'already_sent' };
                                                }
    // Duplicate check (unless explicitly coordinating additional distinct recipient)
    if (!options.allowAdditionalRecipient && leave.adminLeaveNotifications?.submissionEmailSent) {
        console.log(`[AdminLeave] Submission email already sent for ${ leaveId }.Skipping duplicate.`);
        console.log(`[AdminLeave] Submission email already sent for ${ leaveId }.Skipping duplicate.`);
        return { skipped: 'already_sent' };
    }

                                                // Role check: Only applies to Admin leave requests
                                                const isAdmin = String(leave.requesterRole || options.submitter?.role || '').toLowerCase() === 'admin';
                                                if (!isAdmin) {
                                                    return { skipped: 'not_admin_leave' };
                                                }
                                                // Role check: Only applies to Admin leave requests
                                                const isAdmin = String(leave.requesterRole || options.submitter?.role || '').toLowerCase() === 'admin';
                                                if (!isAdmin) {
                                                    return { skipped: 'not_admin_leave' };
                                                }
    // Role check: Only applies to Admin leave requests
    const isAdmin = String(leave.requesterRole || options.submitter?.role || '').toLowerCase() === 'admin';
    if (!isAdmin) {
        return { skipped: 'not_admin_leave' };
    }

                                                const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
                                                const EmployeeModel = options.EmployeeModel || Employee;
                                                const UserModel = options.UserModel || User;
                                                const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
                                                const EmployeeModel = options.EmployeeModel || Employee;
                                                const UserModel = options.UserModel || User;
    const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
    const EmployeeModel = options.EmployeeModel || Employee;
    const UserModel = options.UserModel || User;

                                                // Resolve Manager dynamically
                                                const manager = await resolveManagerRecipient(leave, { EmployeeModel, UserModel });
                                                const { recipient: manager, errorReason } = await resolveManagerRecipientWithMeta(leave, { EmployeeModel, UserModel });
                                                if (!manager || !manager.email) {
                                                    console.warn(`[AdminLeave] Cannot send submission email for ${ leaveId }: manager email could not be resolved`);
                                                    const msg = errorReason || 'Manager email could not be resolved';
                                                    console.warn(`[AdminLeave] Cannot send submission email for ${ leaveId }: ${ msg } `);
                                                    try {
                                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                                $set: { 'adminLeaveNotifications.lastError': 'Manager email could not be resolved' }
    // Resolve Manager dynamically
    const { recipient: manager, errorReason } = await resolveManagerRecipientWithMeta(leave, { EmployeeModel, UserModel });
                                                                if(!manager || !manager.email) {
                                                                const msg = errorReason || 'Manager email could not be resolved';
                                                                console.warn(`[AdminLeave] Cannot send submission email for ${ leaveId }: ${ msg } `);
                                                                try {
                                                                    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                                            $set: { 'adminLeaveNotifications.lastError': msg }
                                                                        });
                                                                    }
                                                                } catch (_) { }
                                                                return { skipped: 'no_recipient' };
                                                                return { skipped: 'no_recipient', error: msg };
                                                            }
                                                        });
                                                    }
    if (!manager || !manager.email) {
        const msg = errorReason || 'Manager email could not be resolved';
        console.warn(`[AdminLeave] Cannot send submission email for ${ leaveId }: ${ msg } `);
        console.warn(`[AdminLeave] Cannot send submission email for ${ leaveId }: ${ msg } `);
        try {
            if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                    $set: { 'adminLeaveNotifications.lastError': msg }
                });
            }
        } catch (_) { }
                                                return { skipped: 'no_recipient', error: msg };
                                            }
        return { skipped: 'no_recipient', error: msg };
    }

                                            const transporter = options.transporter || getLeaveTransporter();
                                            if (existingRecipients.includes(manager.email.toLowerCase())) {
                                                console.log(`[AdminLeave] Manager ${ manager.email } already notified for ${ leaveId }.Skipping duplicate.`);
                                                return { skipped: 'already_notified', recipient: manager.email };
                                            }
                                            if (existingRecipients.includes(manager.email.toLowerCase())) {
                                                console.log(`[AdminLeave] Manager ${ manager.email } already notified for ${ leaveId }.Skipping duplicate.`);
                                                return { skipped: 'already_notified', recipient: manager.email };
                                            }
    if (existingRecipients.includes(manager.email.toLowerCase())) {
        console.log(`[AdminLeave] Manager ${ manager.email } already notified for ${ leaveId }.Skipping duplicate.`);
        console.log(`[AdminLeave] Manager ${ manager.email } already notified for ${ leaveId }.Skipping duplicate.`);
        return { skipped: 'already_notified', recipient: manager.email };
    }

                                            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                                            if (!transporter) {
                                                console.warn(`[AdminLeave] Email transporter not configured.Cannot send email for ${ leaveId }`);
                                                return { skipped: 'no_transporter' };
                                                const msg = 'SMTP transporter unavailable or missing credentials';
                                                console.warn(`[AdminLeave] ${ msg } – cannot send email for ${ leaveId }`);
                                                try {
                                                    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                            $set: { 'adminLeaveNotifications.lastError': msg }
                                                        });
                                                    }
                                                } catch (_) { }
                                                return { skipped: 'no_transporter', error: msg };
                                            }
                                            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                                            if (!transporter) {
                                                const msg = 'SMTP transporter unavailable or missing credentials';
                                                console.warn(`[AdminLeave] ${ msg } – cannot send email for ${ leaveId }`);
                                                try {
                                                    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                            $set: { 'adminLeaveNotifications.lastError': msg }
                                                        });
                                                    }
                                                } catch (_) { }
                                                return { skipped: 'no_transporter', error: msg };
                                            }
    const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
    if (!transporter) {
        const msg = 'SMTP transporter unavailable or missing credentials';
        console.warn(`[AdminLeave] ${ msg } – cannot send email for ${ leaveId }`);
        console.warn(`[AdminLeave] ${ msg } – cannot send email for ${ leaveId }`);
        try {
            if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                    $set: { 'adminLeaveNotifications.lastError': msg }
                });
            }
        } catch (_) { }
        return { skipped: 'no_transporter', error: msg };
    }

                                            const { subject, html } = buildAdminLeaveSubmissionEmail(leave, manager.name);
                                            const sender = options.from || `"Auxin Leave" < ${ process.env.EMAIL_USER }> `;
                                            const { subject, html } = buildAdminLeaveSubmissionEmail(leave, manager.name);
                                            const sender = options.from || `"Auxin Leave" < ${ process.env.EMAIL_USER }> `;
    const { subject, html } = buildAdminLeaveSubmissionEmail(leave, manager.name);
    const sender = options.from || `"Auxin Leave" < ${ process.env.EMAIL_USER }> `;
    const sender = options.from || `"Auxin Leave" < ${ process.env.EMAIL_USER }> `;

                                            try {
                                                await transporter.sendMail({
                                                    from: sender,
                                                    to: manager.email,
                                                    subject,
                                                    html,
                                                });
                                                const mailRes = await sendMailChecked(transporter, {
                                                    from: sender,
                                                    to: manager.email,
                                                    subject,
                                                    html,
                                                });
                                                const mailRes = await sendMailChecked(transporter, {
                                                    from: sender,
                                                    to: manager.email,
                                                    subject,
                                                    html,
                                                });
    const mailRes = await sendMailChecked(transporter, {
        from: sender,
        to: manager.email,
        subject,
        html,
    });

                                                if (mailRes.ok) {
                                                    console.log(`[AdminLeave] Submission email sent for ${ leaveId } to manager ${ manager.email } `);
                                                    const mergedRecipients = [...new Set([...existingRecipients, manager.email])].join(', ');
                                                    if (mailRes.ok) {
                                                        console.log(`[AdminLeave] Submission email sent for ${ leaveId } to manager ${ manager.email } `);
                                                        const mergedRecipients = [...new Set([...existingRecipients, manager.email])].join(', ');
    if (mailRes.ok) {
        console.log(`[AdminLeave] Submission email sent for ${ leaveId } to manager ${ manager.email } `);
        console.log(`[AdminLeave] Submission email sent for ${ leaveId } to manager ${ manager.email } `);
        const mergedRecipients = [...new Set([...existingRecipients, manager.email])].join(', ');

                                                        // Persist notification success
                                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                                $set: {
                                                                    'adminLeaveNotifications.submissionEmailSent': true,
                                                                    'adminLeaveNotifications.submissionEmailSentAt': new Date(),
                                                                    'adminLeaveNotifications.submissionEmailRecipient': manager.email,
                                                                    'adminLeaveNotifications.submissionEmailRecipient': mergedRecipients,
                                                                    'adminLeaveNotifications.lastError': '',
                                                                }
                                                            });
                                                        }
                                                        if (leave.adminLeaveNotifications) {
                                                            leave.adminLeaveNotifications.submissionEmailSent = true;
                                                            leave.adminLeaveNotifications.submissionEmailSentAt = new Date();
                                                            leave.adminLeaveNotifications.submissionEmailRecipient = manager.email;
                                                            leave.adminLeaveNotifications.submissionEmailRecipient = mergedRecipients;
                                                        }
                                                        // Persist notification success
                                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                                $set: {
                                                                    'adminLeaveNotifications.submissionEmailSent': true,
                                                                    'adminLeaveNotifications.submissionEmailSentAt': new Date(),
                                                                    'adminLeaveNotifications.submissionEmailRecipient': mergedRecipients,
                                                                    'adminLeaveNotifications.lastError': '',
                                                                }
                                                            });
                                                        }
                                                        if (leave.adminLeaveNotifications) {
                                                            leave.adminLeaveNotifications.submissionEmailSent = true;
                                                            leave.adminLeaveNotifications.submissionEmailSentAt = new Date();
                                                            leave.adminLeaveNotifications.submissionEmailRecipient = mergedRecipients;
                                                        }
        // Persist notification success
        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                $set: {
                    'adminLeaveNotifications.submissionEmailSent': true,
                    'adminLeaveNotifications.submissionEmailSentAt': new Date(),
                    'adminLeaveNotifications.submissionEmailRecipient': mergedRecipients,
                    'adminLeaveNotifications.lastError': '',
                }
            });
        }
        if (leave.adminLeaveNotifications) {
            leave.adminLeaveNotifications.submissionEmailSent = true;
            leave.adminLeaveNotifications.submissionEmailSentAt = new Date();
            leave.adminLeaveNotifications.submissionEmailRecipient = mergedRecipients;
        }

                                                        return { sent: [manager.email], recipient: manager.email };
                                                    } catch (err) {
                                                        const errMsg = err?.message || String(err);
                                                        console.error(`[AdminLeave] Submission email failed for ${ leaveId } to ${ manager.email }: `, errMsg);
                                                        try {
                                                            if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                                    $set: { 'adminLeaveNotifications.lastError': errMsg }
                                                                });
                                                            }
                                                        } catch (_) { }
                                                        return { failed: [manager.email], error: errMsg };
                                                    }
                                                    return { sent: [manager.email], recipient: manager.email };
                                                }
        return { sent: [manager.email], recipient: manager.email };
    }

                                                const errMsg = mailRes.error || 'SMTP send failure';
                                                console.error(`[AdminLeave] Submission email failed for ${ leaveId } to ${ manager.email }: `, errMsg);
                                                try {
                                                    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                            $set: { 'adminLeaveNotifications.lastError': errMsg }
                                                        });
                                                    }
                                                } catch (_) { }
                                                return { failed: [manager.email], error: errMsg };
                                            }
    const errMsg = mailRes.error || 'SMTP send failure';
                                            console.error(`[AdminLeave] Submission email failed for ${ leaveId } to ${ manager.email }: `, errMsg);
                                            try {
                                                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                    await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                        $set: { 'adminLeaveNotifications.lastError': errMsg }
                                                    });
                                                }
                                            } catch (_) { }
                                            return { failed: [manager.email], error: errMsg };
                                        }
    console.error(`[AdminLeave] Submission email failed for ${ leaveId } to ${ manager.email }: `, errMsg);
    console.error(`[AdminLeave] Submission email failed for ${ leaveId } to ${ manager.email }: `, errMsg);
    try {
        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                $set: { 'adminLeaveNotifications.lastError': errMsg }
            });
        }
    } catch (_) { }
    return { failed: [manager.email], error: errMsg };
}

                                        /**
                                         * Sends approval confirmation email to the requesting Admin when a Manager approves the request.
                                         * - Idempotent: Skips if approvalEmailSent is true.
                                         * - Non-throwing.
                                         */
                                        async function sendAdminLeaveApprovedEmail(leave, options = {}) {
                                            const leaveId = String(leave?._id || '');
                                            if (!leave) return { skipped: 'no_leave' };
/**
 * Sends approval confirmation email to the requesting Admin when a Manager approves the request.
 * - Idempotent: Skips if approvalEmailSent is true.
 * - Non-throwing.
 */
async function sendAdminLeaveApprovedEmail(leave, options = {}) {
    const leaveId = String(leave?._id || '');
    if (!leave) return { skipped: 'no_leave' };

                                            // Duplicate check
                                            if (leave.adminLeaveNotifications?.approvalEmailSent) {
                                                console.log(`[AdminLeave] Approval email already sent for ${ leaveId }.Skipping duplicate.`);
                                                return { skipped: 'already_sent' };
                                            }
    // Duplicate check
    if (leave.adminLeaveNotifications?.approvalEmailSent) {
        console.log(`[AdminLeave] Approval email already sent for ${ leaveId }.Skipping duplicate.`);
        console.log(`[AdminLeave] Approval email already sent for ${ leaveId }.Skipping duplicate.`);
        return { skipped: 'already_sent' };
    }

                                            // Role check: Only applies to Admin leave requests
                                            const isAdmin = String(leave.requesterRole || '').toLowerCase() === 'admin';
                                            if (!isAdmin) {
                                                return { skipped: 'not_admin_leave' };
                                            }
    // Role check: Only applies to Admin leave requests
    const isAdmin = String(leave.requesterRole || '').toLowerCase() === 'admin';
    if (!isAdmin) {
        return { skipped: 'not_admin_leave' };
    }

                                            const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
                                            const EmployeeModel = options.EmployeeModel || Employee;
                                            const UserModel = options.UserModel || User;
    const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
    const EmployeeModel = options.EmployeeModel || Employee;
    const UserModel = options.UserModel || User;

                                            // Resolve Admin requester dynamically
                                            const admin = await resolveAdminRequesterRecipient(leave, { EmployeeModel, UserModel });
                                            if (!admin || !admin.email) {
                                                console.warn(`[AdminLeave] Cannot send approval email for ${ leaveId }: Admin email could not be resolved`);
                                                try {
                                                    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                            $set: { 'adminLeaveNotifications.lastError': 'Admin requester email could not be resolved' }
                                                        });
                                                    }
                                                } catch (_) { }
                                                return { skipped: 'no_recipient' };
                                            }
    // Resolve Admin requester dynamically
    const admin = await resolveAdminRequesterRecipient(leave, { EmployeeModel, UserModel });
    if (!admin || !admin.email) {
        console.warn(`[AdminLeave] Cannot send approval email for ${ leaveId }: Admin email could not be resolved`);
        console.warn(`[AdminLeave] Cannot send approval email for ${ leaveId }: Admin email could not be resolved`);
        try {
            if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                    $set: { 'adminLeaveNotifications.lastError': 'Admin requester email could not be resolved' }
                });
            }
        } catch (_) { }
        return { skipped: 'no_recipient' };
    }

                                            const transporter = options.transporter || getLeaveTransporter();
                                            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                                            if (!transporter) {
                                                console.warn(`[AdminLeave] Email transporter not configured for approval email ${ leaveId } `);
                                                return { skipped: 'no_transporter' };
                                                const msg = 'SMTP transporter unavailable or missing credentials';
                                                console.warn(`[AdminLeave] ${ msg } for approval email ${ leaveId } `);
                                                try {
                                                    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                            $set: { 'adminLeaveNotifications.lastError': msg }
                                                        });
                                                    }
                                                } catch (_) { }
                                                return { skipped: 'no_transporter', error: msg };
                                            }
                                            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                                            if (!transporter) {
                                                const msg = 'SMTP transporter unavailable or missing credentials';
                                                console.warn(`[AdminLeave] ${ msg } for approval email ${ leaveId } `);
                                                try {
                                                    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                            $set: { 'adminLeaveNotifications.lastError': msg }
                                                        });
                                                    }
                                                } catch (_) { }
                                                return { skipped: 'no_transporter', error: msg };
                                            }
    const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
    if (!transporter) {
        const msg = 'SMTP transporter unavailable or missing credentials';
        console.warn(`[AdminLeave] ${ msg } for approval email ${ leaveId } `);
        console.warn(`[AdminLeave] ${ msg } for approval email ${ leaveId } `);
        try {
            if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                    $set: { 'adminLeaveNotifications.lastError': msg }
                });
            }
        } catch (_) { }
        return { skipped: 'no_transporter', error: msg };
    }

                                            const managerName = options.manager?.username || options.managerName || leave.reportingManager || 'Reporting Manager';
                                            const remarks = options.remarks || leave.changeRemarks || '';
                                            const { subject, html } = buildAdminLeaveApprovedEmail(leave, { managerName, remarks });
                                            const sender = options.from || `"Auxin Leave" < ${ process.env.EMAIL_USER }> `;
                                            const managerName = options.manager?.username || options.managerName || leave.reportingManager || 'Reporting Manager';
                                            const remarks = options.remarks || leave.changeRemarks || '';
                                            const { subject, html } = buildAdminLeaveApprovedEmail(leave, { managerName, remarks });
                                            const sender = options.from || `"Auxin Leave" < ${ process.env.EMAIL_USER }> `;
    const managerName = options.manager?.username || options.managerName || leave.reportingManager || 'Reporting Manager';
    const remarks = options.remarks || leave.changeRemarks || '';
    const { subject, html } = buildAdminLeaveApprovedEmail(leave, { managerName, remarks });
    const sender = options.from || `"Auxin Leave" < ${ process.env.EMAIL_USER }> `;
    const sender = options.from || `"Auxin Leave" < ${ process.env.EMAIL_USER }> `;

                                            try {
                                                await transporter.sendMail({
                                                    from: sender,
                                                    to: admin.email,
                                                    subject,
                                                    html,
                                                });
                                                const mailRes = await sendMailChecked(transporter, {
                                                    from: sender,
                                                    to: admin.email,
                                                    subject,
                                                    html,
                                                });
                                                const mailRes = await sendMailChecked(transporter, {
                                                    from: sender,
                                                    to: admin.email,
                                                    subject,
                                                    html,
                                                });
    const mailRes = await sendMailChecked(transporter, {
        from: sender,
        to: admin.email,
        subject,
        html,
    });

                                                if (mailRes.ok) {
                                                    console.log(`[AdminLeave] Approval confirmation email sent for ${ leaveId } to Admin ${ admin.email } `);
                                                    if (mailRes.ok) {
                                                        console.log(`[AdminLeave] Approval confirmation email sent for ${ leaveId } to Admin ${ admin.email } `);
    if (mailRes.ok) {
        console.log(`[AdminLeave] Approval confirmation email sent for ${ leaveId } to Admin ${ admin.email } `);
        console.log(`[AdminLeave] Approval confirmation email sent for ${ leaveId } to Admin ${ admin.email } `);

                                                        // Persist notification success
                                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                                $set: {
                                                                    'adminLeaveNotifications.approvalEmailSent': true,
                                                                    'adminLeaveNotifications.approvalEmailSentAt': new Date(),
                                                                    'adminLeaveNotifications.approvalEmailRecipient': admin.email,
                                                                    'adminLeaveNotifications.lastError': '',
                                                                }
                                                            });
                                                        }
                                                        if (leave.adminLeaveNotifications) {
                                                            leave.adminLeaveNotifications.approvalEmailSent = true;
                                                            leave.adminLeaveNotifications.approvalEmailSentAt = new Date();
                                                            leave.adminLeaveNotifications.approvalEmailRecipient = admin.email;
                                                        }
                                                        // Persist notification success
                                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                                $set: {
                                                                    'adminLeaveNotifications.approvalEmailSent': true,
                                                                    'adminLeaveNotifications.approvalEmailSentAt': new Date(),
                                                                    'adminLeaveNotifications.approvalEmailRecipient': admin.email,
                                                                    'adminLeaveNotifications.lastError': '',
                                                                }
                                                            });
                                                        }
                                                        if (leave.adminLeaveNotifications) {
                                                            leave.adminLeaveNotifications.approvalEmailSent = true;
                                                            leave.adminLeaveNotifications.approvalEmailSentAt = new Date();
                                                            leave.adminLeaveNotifications.approvalEmailRecipient = admin.email;
                                                        }
        // Persist notification success
        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                $set: {
                    'adminLeaveNotifications.approvalEmailSent': true,
                    'adminLeaveNotifications.approvalEmailSentAt': new Date(),
                    'adminLeaveNotifications.approvalEmailRecipient': admin.email,
                    'adminLeaveNotifications.lastError': '',
                }
            });
        }
        if (leave.adminLeaveNotifications) {
            leave.adminLeaveNotifications.approvalEmailSent = true;
            leave.adminLeaveNotifications.approvalEmailSentAt = new Date();
            leave.adminLeaveNotifications.approvalEmailRecipient = admin.email;
        }

                                                        return { sent: [admin.email], recipient: admin.email };
                                                    } catch (err) {
                                                        const errMsg = err?.message || String(err);
                                                        console.error(`[AdminLeave] Approval email failed for ${ leaveId } to ${ admin.email }: `, errMsg);
                                                        try {
                                                            if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                                    $set: { 'adminLeaveNotifications.lastError': errMsg }
                                                                });
                                                            }
                                                        } catch (_) { }
                                                        return { failed: [admin.email], error: errMsg };
                                                    }
                                                    return { sent: [admin.email], recipient: admin.email };
                                                }
        return { sent: [admin.email], recipient: admin.email };
    }

                                                const errMsg = mailRes.error || 'SMTP send failure';
                                                console.error(`[AdminLeave] Approval email failed for ${ leaveId } to ${ admin.email }: `, errMsg);
                                                try {
                                                    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                            $set: { 'adminLeaveNotifications.lastError': errMsg }
                                                        });
                                                    }
                                                } catch (_) { }
                                                return { failed: [admin.email], error: errMsg };
                                            }
    const errMsg = mailRes.error || 'SMTP send failure';
                                            console.error(`[AdminLeave] Approval email failed for ${ leaveId } to ${ admin.email }: `, errMsg);
                                            try {
                                                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                    await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                        $set: { 'adminLeaveNotifications.lastError': errMsg }
                                                    });
                                                }
                                            } catch (_) { }
                                            return { failed: [admin.email], error: errMsg };
                                        }
    console.error(`[AdminLeave] Approval email failed for ${ leaveId } to ${ admin.email }: `, errMsg);
    console.error(`[AdminLeave] Approval email failed for ${ leaveId } to ${ admin.email }: `, errMsg);
    try {
        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                $set: { 'adminLeaveNotifications.lastError': errMsg }
            });
        }
    } catch (_) { }
    return { failed: [admin.email], error: errMsg };
}

                                        /**
                                         * Sends rejection notification email to the requesting Admin when a Manager rejects the request.
                                         * - Idempotent: Skips if rejectionEmailSent is true.
                                         * - Non-throwing.
                                         */
                                        async function sendAdminLeaveRejectedEmail(leave, options = {}) {
                                            const leaveId = String(leave?._id || '');
                                            if (!leave) return { skipped: 'no_leave' };
/**
 * Sends rejection notification email to the requesting Admin when a Manager rejects the request.
 * - Idempotent: Skips if rejectionEmailSent is true.
 * - Non-throwing.
 */
async function sendAdminLeaveRejectedEmail(leave, options = {}) {
    const leaveId = String(leave?._id || '');
    if (!leave) return { skipped: 'no_leave' };

                                            // Duplicate check
                                            if (leave.adminLeaveNotifications?.rejectionEmailSent) {
                                                console.log(`[AdminLeave] Rejection email already sent for ${ leaveId }.Skipping duplicate.`);
                                                return { skipped: 'already_sent' };
                                            }
    // Duplicate check
    if (leave.adminLeaveNotifications?.rejectionEmailSent) {
        console.log(`[AdminLeave] Rejection email already sent for ${ leaveId }.Skipping duplicate.`);
        console.log(`[AdminLeave] Rejection email already sent for ${ leaveId }.Skipping duplicate.`);
        return { skipped: 'already_sent' };
    }

                                            // Role check: Only applies to Admin leave requests
                                            const isAdmin = String(leave.requesterRole || '').toLowerCase() === 'admin';
                                            if (!isAdmin) {
                                                return { skipped: 'not_admin_leave' };
                                            }
    // Role check: Only applies to Admin leave requests
    const isAdmin = String(leave.requesterRole || '').toLowerCase() === 'admin';
    if (!isAdmin) {
        return { skipped: 'not_admin_leave' };
    }

                                            const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
                                            const EmployeeModel = options.EmployeeModel || Employee;
                                            const UserModel = options.UserModel || User;
    const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
    const EmployeeModel = options.EmployeeModel || Employee;
    const UserModel = options.UserModel || User;

                                            // Resolve Admin requester dynamically
                                            const admin = await resolveAdminRequesterRecipient(leave, { EmployeeModel, UserModel });
                                            if (!admin || !admin.email) {
                                                console.warn(`[AdminLeave] Cannot send rejection email for ${ leaveId }: Admin email could not be resolved`);
                                                try {
                                                    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                            $set: { 'adminLeaveNotifications.lastError': 'Admin requester email could not be resolved' }
                                                        });
                                                    }
                                                } catch (_) { }
                                                return { skipped: 'no_recipient' };
                                            }
    // Resolve Admin requester dynamically
    const admin = await resolveAdminRequesterRecipient(leave, { EmployeeModel, UserModel });
    if (!admin || !admin.email) {
        console.warn(`[AdminLeave] Cannot send rejection email for ${ leaveId }: Admin email could not be resolved`);
        console.warn(`[AdminLeave] Cannot send rejection email for ${ leaveId }: Admin email could not be resolved`);
        try {
            if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                    $set: { 'adminLeaveNotifications.lastError': 'Admin requester email could not be resolved' }
                });
            }
        } catch (_) { }
        return { skipped: 'no_recipient' };
    }

                                            const transporter = options.transporter || getLeaveTransporter();
                                            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                                            if (!transporter) {
                                                console.warn(`[AdminLeave] Email transporter not configured for rejection email ${ leaveId } `);
                                                return { skipped: 'no_transporter' };
                                                const msg = 'SMTP transporter unavailable or missing credentials';
                                                console.warn(`[AdminLeave] ${ msg } for rejection email ${ leaveId } `);
                                                try {
                                                    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                            $set: { 'adminLeaveNotifications.lastError': msg }
                                                        });
                                                    }
                                                } catch (_) { }
                                                return { skipped: 'no_transporter', error: msg };
                                            }
                                            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                                            if (!transporter) {
                                                const msg = 'SMTP transporter unavailable or missing credentials';
                                                console.warn(`[AdminLeave] ${ msg } for rejection email ${ leaveId } `);
                                                try {
                                                    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                            $set: { 'adminLeaveNotifications.lastError': msg }
                                                        });
                                                    }
                                                } catch (_) { }
                                                return { skipped: 'no_transporter', error: msg };
                                            }
    const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
    if (!transporter) {
        const msg = 'SMTP transporter unavailable or missing credentials';
        console.warn(`[AdminLeave] ${ msg } for rejection email ${ leaveId } `);
        console.warn(`[AdminLeave] ${ msg } for rejection email ${ leaveId } `);
        try {
            if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                    $set: { 'adminLeaveNotifications.lastError': msg }
                });
            }
        } catch (_) { }
        return { skipped: 'no_transporter', error: msg };
    }

                                            const managerName = options.manager?.username || options.managerName || leave.reportingManager || 'Reporting Manager';
                                            const remarks = options.remarks || leave.changeRemarks || '';
                                            const { subject, html } = buildAdminLeaveRejectedEmail(leave, { managerName, remarks });
                                            const sender = options.from || `"Auxin Leave" < ${ process.env.EMAIL_USER }> `;
                                            const managerName = options.manager?.username || options.managerName || leave.reportingManager || 'Reporting Manager';
                                            const remarks = options.remarks || leave.changeRemarks || '';
                                            const { subject, html } = buildAdminLeaveRejectedEmail(leave, { managerName, remarks });
                                            const sender = options.from || `"Auxin Leave" < ${ process.env.EMAIL_USER }> `;
    const managerName = options.manager?.username || options.managerName || leave.reportingManager || 'Reporting Manager';
    const remarks = options.remarks || leave.changeRemarks || '';
    const { subject, html } = buildAdminLeaveRejectedEmail(leave, { managerName, remarks });
    const sender = options.from || `"Auxin Leave" < ${ process.env.EMAIL_USER }> `;
    const sender = options.from || `"Auxin Leave" < ${ process.env.EMAIL_USER }> `;

                                            try {
                                                await transporter.sendMail({
                                                    from: sender,
                                                    to: admin.email,
                                                    subject,
                                                    html,
                                                });
                                                const mailRes = await sendMailChecked(transporter, {
                                                    from: sender,
                                                    to: admin.email,
                                                    subject,
                                                    html,
                                                });
                                                const mailRes = await sendMailChecked(transporter, {
                                                    from: sender,
                                                    to: admin.email,
                                                    subject,
                                                    html,
                                                });
    const mailRes = await sendMailChecked(transporter, {
        from: sender,
        to: admin.email,
        subject,
        html,
    });

                                                if (mailRes.ok) {
                                                    console.log(`[AdminLeave] Rejection notification email sent for ${ leaveId } to Admin ${ admin.email } `);
                                                    if (mailRes.ok) {
                                                        console.log(`[AdminLeave] Rejection notification email sent for ${ leaveId } to Admin ${ admin.email } `);
    if (mailRes.ok) {
        console.log(`[AdminLeave] Rejection notification email sent for ${ leaveId } to Admin ${ admin.email } `);
        console.log(`[AdminLeave] Rejection notification email sent for ${ leaveId } to Admin ${ admin.email } `);

                                                        // Persist notification success
                                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                                $set: {
                                                                    'adminLeaveNotifications.rejectionEmailSent': true,
                                                                    'adminLeaveNotifications.rejectionEmailSentAt': new Date(),
                                                                    'adminLeaveNotifications.rejectionEmailRecipient': admin.email,
                                                                    'adminLeaveNotifications.lastError': '',
                                                                }
                                                            });
                                                        }
                                                        if (leave.adminLeaveNotifications) {
                                                            leave.adminLeaveNotifications.rejectionEmailSent = true;
                                                            leave.adminLeaveNotifications.rejectionEmailSentAt = new Date();
                                                            leave.adminLeaveNotifications.rejectionEmailRecipient = admin.email;
                                                        }
                                                        // Persist notification success
                                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                                $set: {
                                                                    'adminLeaveNotifications.rejectionEmailSent': true,
                                                                    'adminLeaveNotifications.rejectionEmailSentAt': new Date(),
                                                                    'adminLeaveNotifications.rejectionEmailRecipient': admin.email,
                                                                    'adminLeaveNotifications.lastError': '',
                                                                }
                                                            });
                                                        }
                                                        if (leave.adminLeaveNotifications) {
                                                            leave.adminLeaveNotifications.rejectionEmailSent = true;
                                                            leave.adminLeaveNotifications.rejectionEmailSentAt = new Date();
                                                            leave.adminLeaveNotifications.rejectionEmailRecipient = admin.email;
                                                        }
        // Persist notification success
        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                $set: {
                    'adminLeaveNotifications.rejectionEmailSent': true,
                    'adminLeaveNotifications.rejectionEmailSentAt': new Date(),
                    'adminLeaveNotifications.rejectionEmailRecipient': admin.email,
                    'adminLeaveNotifications.lastError': '',
                }
            });
        }
        if (leave.adminLeaveNotifications) {
            leave.adminLeaveNotifications.rejectionEmailSent = true;
            leave.adminLeaveNotifications.rejectionEmailSentAt = new Date();
            leave.adminLeaveNotifications.rejectionEmailRecipient = admin.email;
        }

                                                        return { sent: [admin.email], recipient: admin.email };
                                                    } catch (err) {
                                                        const errMsg = err?.message || String(err);
                                                        console.error(`[AdminLeave] Rejection email failed for ${ leaveId } to ${ admin.email }: `, errMsg);
                                                        try {
                                                            if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                                    $set: { 'adminLeaveNotifications.lastError': errMsg }
                                                                });
                                                            }
                                                        } catch (_) { }
                                                        return { failed: [admin.email], error: errMsg };
                                                    }
                                                    return { sent: [admin.email], recipient: admin.email };
                                                }
        return { sent: [admin.email], recipient: admin.email };
    }

                                                const errMsg = mailRes.error || 'SMTP send failure';
                                                console.error(`[AdminLeave] Rejection email failed for ${ leaveId } to ${ admin.email }: `, errMsg);
                                                try {
                                                    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                            $set: { 'adminLeaveNotifications.lastError': errMsg }
                                                        });
                                                    }
                                                } catch (_) { }
                                                return { failed: [admin.email], error: errMsg };
                                            }
    const errMsg = mailRes.error || 'SMTP send failure';
                                            console.error(`[AdminLeave] Rejection email failed for ${ leaveId } to ${ admin.email }: `, errMsg);
                                            try {
                                                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                                    await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                        $set: { 'adminLeaveNotifications.lastError': errMsg }
                                                    });
                                                }
                                            } catch (_) { }
                                            return { failed: [admin.email], error: errMsg };
                                        }
    console.error(`[AdminLeave] Rejection email failed for ${ leaveId } to ${ admin.email }: `, errMsg);
    console.error(`[AdminLeave] Rejection email failed for ${ leaveId } to ${ admin.email }: `, errMsg);
    try {
        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                $set: { 'adminLeaveNotifications.lastError': errMsg }
            });
        }
    } catch (_) { }
    return { failed: [admin.email], error: errMsg };
}

                                        /**
                                         * Dynamically resolves all selected Approval Manager recipients.
                                         * Hierarchy for each manager:
                                         *  1. Direct email check
                                         *  2. Search Employee collection by employeeName
                                         *  3. Search User collection by username or emailId
                                         *  4. Fallback to resolveManagerRecipient if no approval managers defined.
                                         */
                                        async function resolveApprovalManagerRecipients(leave, { EmployeeModel = Employee, UserModel = User } = {}) {
                                            if (!leave) return [];
/**
 * Dynamically resolves all selected Approval Manager recipients.
 * Hierarchy for each manager:
 *  1. Direct email check
 *  2. Search Employee collection by employeeName
 *  3. Search User collection by username or emailId
 *  4. Fallback to resolveManagerRecipient if no approval managers defined.
 */
async function resolveApprovalManagerRecipients(leave, { EmployeeModel = Employee, UserModel = User } = {}) {
    if (!leave) return [];

                                            const rawList = [];
                                            if (Array.isArray(leave.approvalManagers) && leave.approvalManagers.length > 0) {
                                                rawList.push(...leave.approvalManagers);
                                            } else if (leave.approvalManager) {
                                                rawList.push(leave.approvalManager);
                                            }
    const rawList = [];
    if (Array.isArray(leave.approvalManagers) && leave.approvalManagers.length > 0) {
        rawList.push(...leave.approvalManagers);
    } else if (leave.approvalManager) {
        rawList.push(leave.approvalManager);
    }

                                            // Clean and split any comma-separated values
                                            const managerNames = [];
                                            rawList.forEach(item => {
                                                if (!item) return;
                                                String(item).split(',').forEach(part => {
                                                    const trimmed = part.trim();
                                                    if (trimmed && !managerNames.includes(trimmed)) {
                                                        managerNames.push(trimmed);
                                                    }
                                                });
                                            });
    // Clean and split any comma-separated values
    const managerNames = [];
    rawList.forEach(item => {
        if (!item) return;
        String(item).split(',').forEach(part => {
            const trimmed = part.trim();
            if (trimmed && !managerNames.includes(trimmed)) {
                managerNames.push(trimmed);
            }
        });
    });

                                            // If no approval managers specified, fallback to reporting manager
                                            if (managerNames.length === 0) {
                                                const fallback = await resolveManagerRecipient(leave, { EmployeeModel, UserModel });
                                                return fallback ? [fallback] : [];
                                            }
    // If no approval managers specified, fallback to reporting manager
    if (managerNames.length === 0) {
        const fallback = await resolveManagerRecipient(leave, { EmployeeModel, UserModel });
        return fallback ? [fallback] : [];
    }

                                            const recipients = [];
                                            const seenEmails = new Set();
    const recipients = [];
    const seenEmails = new Set();

                                            for (const nameOrEmail of managerNames) {
                                                if (isValidEmail(nameOrEmail)) {
                                                    const email = nameOrEmail.toLowerCase().trim();
                                                    if (!seenEmails.has(email)) {
                                                        seenEmails.add(email);
                                                        recipients.push({ email, name: nameOrEmail });
                                                    }
                                                    continue;
                                                }
    for (const nameOrEmail of managerNames) {
        if (isValidEmail(nameOrEmail)) {
            const email = nameOrEmail.toLowerCase().trim();
            if (!seenEmails.has(email)) {
                seenEmails.add(email);
                recipients.push({ email, name: nameOrEmail });
            }
            continue;
        }

                                                const regex = new RegExp(`^ ${ escapeRegex(nameOrEmail) } $`, 'i');
                                                let matchedEmail = null;
                                                let matchedName = nameOrEmail;
        const regex = new RegExp(`^ ${ escapeRegex(nameOrEmail) } $`, 'i');
        const regex = new RegExp(`^ ${ escapeRegex(nameOrEmail) } $`, 'i');
        let matchedEmail = null;
        let matchedName = nameOrEmail;

                                                // Check Employee
                                                try {
                                                    const emp = await execQuery(EmployeeModel.findOne({ employeeName: regex }));
                                                    if (isValidEmail(emp?.emailId)) {
                                                        matchedEmail = emp.emailId.trim().toLowerCase();
                                                        matchedName = emp.employeeName || nameOrEmail;
                                                    }
                                                } catch (_) { }
        // Check Employee
        try {
            const emp = await execQuery(EmployeeModel.findOne({ employeeName: regex }));
            if (isValidEmail(emp?.emailId)) {
                matchedEmail = emp.emailId.trim().toLowerCase();
                matchedName = emp.employeeName || nameOrEmail;
            }
        } catch (_) { }

                                                // Check User if not found
                                                if (!matchedEmail) {
                                                    try {
                                                        const user = await execQuery(UserModel.findOne({
                                                            $or: [{ username: regex }, { emailId: regex }]
                                                        }));
                                                        if (isValidEmail(user?.emailId)) {
                                                            matchedEmail = user.emailId.trim().toLowerCase();
                                                            matchedName = user.username || nameOrEmail;
                                                        }
                                                    } catch (_) { }
                                                }
        // Check User if not found
        if (!matchedEmail) {
            try {
                const user = await execQuery(UserModel.findOne({
                    $or: [{ username: regex }, { emailId: regex }]
                }));
                if (isValidEmail(user?.emailId)) {
                    matchedEmail = user.emailId.trim().toLowerCase();
                    matchedName = user.username || nameOrEmail;
                }
            } catch (_) { }
        }

                                                if (matchedEmail && !seenEmails.has(matchedEmail)) {
                                                    seenEmails.add(matchedEmail);
                                                    recipients.push({ email: matchedEmail, name: matchedName });
                                                }
                                            }
        if (matchedEmail && !seenEmails.has(matchedEmail)) {
            seenEmails.add(matchedEmail);
            recipients.push({ email: matchedEmail, name: matchedName });
        }
    }

                                            // If resolution failed, fallback to reporting manager
                                            if (recipients.length === 0) {
                                                // Only fallback to reporting manager when no explicit approval managers were provided
                                                if (recipients.length === 0 && managerNames.length === 0) {
                                                    const fallback = await resolveManagerRecipient(leave, { EmployeeModel, UserModel });
                                                    if (fallback) recipients.push(fallback);
                                                }
                                                // Only fallback to reporting manager when no explicit approval managers were provided
                                                if (recipients.length === 0 && managerNames.length === 0) {
                                                    const fallback = await resolveManagerRecipient(leave, { EmployeeModel, UserModel });
                                                    if (fallback) recipients.push(fallback);
                                                }
    // Only fallback to reporting manager when no explicit approval managers were provided
    if (recipients.length === 0 && managerNames.length === 0) {
        const fallback = await resolveManagerRecipient(leave, { EmployeeModel, UserModel });
        if (fallback) recipients.push(fallback);
    }

                                                return recipients;
                                            }
                                            return recipients;
                                        }
    return recipients;
}

                                        /** Subject + HTML for Leave Request Approval -> Sent to Approval Manager(s) */
                                        function buildLeaveApprovalRequestEmail(leave, managerName = '') {
                                            const employeeName = leave?.employeeName || 'Employee';
                                            const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || '';
                                            const leaveId = String(leave?._id || '');
                                            const link = leaveManagementUrl();
/** Subject + HTML for Leave Request Approval -> Sent to Approval Manager(s) */
function buildLeaveApprovalRequestEmail(leave, managerName = '') {
    const employeeName = leave?.employeeName || 'Employee';
    const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || '';
    const leaveId = String(leave?._id || '');
    const link = leaveManagementUrl();

                                            const rows = [
                                                ['Employee Name', employeeName],
                                                ['Employee ID', employeeCode || 'N/A'],
                                                ['Department', leave?.department || 'N/A'],
                                                ['Reporting Manager', leave?.reportingManager || 'N/A'],
                                                ['Leave Type', leave?.leaveType || 'N/A'],
                                                ['Leave Start Date', formatDate(leave?.startDate)],
                                                ['Leave End Date', formatDate(leave?.endDate)],
                                                ['Number of Leave Days', leaveDaysLabel(leave)],
                                                ['Reason for Leave', leave?.reason || 'N/A'],
                                                ['Current Status', 'Pending Approval'],
                                                ['Reference ID', leaveId || 'N/A'],
                                                ['Applied On', formatDate(leave?.appliedOn || leave?.createdAt || new Date())],
                                            ];
    const rows = [
        ['Employee Name', employeeName],
        ['Employee ID', employeeCode || 'N/A'],
        ['Department', leave?.department || 'N/A'],
        ['Reporting Manager', leave?.reportingManager || 'N/A'],
        ['Leave Type', leave?.leaveType || 'N/A'],
        ['Leave Start Date', formatDate(leave?.startDate)],
        ['Leave End Date', formatDate(leave?.endDate)],
        ['Number of Leave Days', leaveDaysLabel(leave)],
        ['Reason for Leave', leave?.reason || 'N/A'],
        ['Current Status', 'Pending Approval'],
        ['Reference ID', leaveId || 'N/A'],
        ['Applied On', formatDate(leave?.appliedOn || leave?.createdAt || new Date())],
    ];

                                            const rowsHtml = rows
                                                .map(
                                                    ([label, value]) => `
                                const rowsHtml = rows
                                    .map(
                                        ([label, value]) => `
    const rowsHtml = rows
        .map(
            ([label, value]) => `
                                            < tr >
                    <td style="padding: 7px 12px 7px 0; color: #555; white-space: nowrap; vertical-align: top;"><strong>${escapeHtml(label)}:</strong></td>
                    <td style="padding: 7px 0; color: #111;">${escapeHtml(value)}</td>
                </tr > `
                                            )
                                            .join('');
        )
        .join('');

                                        const buttonHtml = link
                                            ? `< p style = "margin-top: 24px;" >
    const buttonHtml = link
                                    ? `< p style = "margin-top: 24px;" >
                                                <a href="${escapeHtml(link)}" style="background: #0284c7; color: #ffffff; padding: 11px 22px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Review & Approve Leave</a>
           </p >
                                            <p style="font-size: 12px; color: #777;">Approval from any one designated Approval Manager is sufficient to approve this request.</p>`
                                    : `< p style = "margin-top: 20px; color: #555;" > Please sign in to Sonashi HRMS Leave Management to review, approve, or reject this request.</p > `;
        : `< p style = "margin-top: 20px; color: #555;" > Please sign in to Sonashi HRMS Leave Management to review, approve, or reject this request.</p > `;
        ?`<p style="margin-top: 24px;">
                <a href="${escapeHtml(link)}" style="background: #0284c7; color: #ffffff; padding: 11px 22px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Review & Approve Leave</a>
           </p>
           <p style="font-size: 12px; color: #777;">Approval from any one designated Approval Manager is sufficient to approve this request.</p>`
        : `<p style="margin-top: 20px; color: #555;">Please sign in to Sonashi HRMS Leave Management to review, approve, or reject this request.</p>`;

                                const html = `
                                        const html = `
                                const html = `
        <div style="font-family: Arial, sans-serif; padding: 24px; max-width: 600px; border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff;">
            <div style="border-bottom: 2px solid #0284c7; padding-bottom: 12px; margin-bottom: 16px;">
                <h2 style="color: #0284c7; margin: 0; font-size: 20px;">Leave Approval Request – Action Required</h2>
            </div>
            <p style="color: #333; font-size: 14px; line-height: 1.5;">
                Dear <strong>${escapeHtml(managerName || 'Manager')}</strong>,<br/>
                A leave request submitted by <strong>${escapeHtml(employeeName)}</strong> is awaiting your approval.
            </p>
            <table style="border-collapse: collapse; font-size: 14px; width: 100%; margin: 16px 0;">
                ${rowsHtml}
            </table>
            ${buttonHtml}
            <div style="margin-top: 28px; padding-top: 12px; border-top: 1px solid #edf2f7; font-size: 11px; color: #a0aec0;">
                This is an automated notification from the Sonashi HRMS system.
            </div>
        </div>
    `;

                                const subject = `Leave Approval Request: ${employeeName}${employeeCode ? ` (${employeeCode})` : ''} – ${leave?.leaveType || 'Leave'}`;
                                return { subject, html };
                            }
                            const subject = `Leave Approval Request: ${employeeName}${employeeCode ? ` (${employeeCode})` : ''} – ${leave?.leaveType || 'Leave'}`;
                            return { subject, html };
                        }
                        const subject = `Leave Approval Request: ${employeeName}${employeeCode ? ` (${employeeCode})` : ''} – ${leave?.leaveType || 'Leave'}`;
                        return { subject, html };
                    }

                    /** Subject + HTML for Automated Pending Leave Reminder (3-day / 7-day) */
                    function buildLeaveReminderEmail(leave, daysGap, managerName = '') {
                        const employeeName = leave?.employeeName || 'Employee';
                        const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || '';
                        const link = leaveManagementUrl();
                        /** Subject + HTML for Automated Pending Leave Reminder (3-day / 7-day) */
                        function buildLeaveReminderEmail(leave, daysGap, managerName = '') {
                            const employeeName = leave?.employeeName || 'Employee';
                            const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || '';
                            const link = leaveManagementUrl();
                            /** Subject + HTML for Automated Pending Leave Reminder (3-day / 7-day) */
                            function buildLeaveReminderEmail(leave, daysGap, managerName = '') {
                                const employeeName = leave?.employeeName || 'Employee';
                                const employeeCode = leave?.employeeId || leave?.linkedEmployeeCode || '';
                                const link = leaveManagementUrl();

                                const html = `
    const html = `
                                    < div style = "font-family: Arial, sans-serif; padding: 24px; max-width: 600px; border: 1px solid #fed7aa; border-radius: 8px; background: #fffbeb;" >
                                        <div style="font-family: Arial, sans-serif; padding: 24px; max-width: 600px; border: 1px solid #fed7aa; border-radius: 8px; background: #fffbeb;">
                                            <div style="border-bottom: 2px solid #f97316; padding-bottom: 12px; margin-bottom: 16px;">
                                                <h2 style="color: #c2410c; margin: 0; font-size: 20px;">Reminder: Pending Leave Approval (${daysGap} Days)</h2>
                                            </div>
                                            <p style="color: #333; font-size: 14px; line-height: 1.5;">
                                                Dear <strong>${escapeHtml(managerName || 'Manager')}</strong>,<br />
                                                This is a friendly reminder that the following leave request has been pending your approval for <strong>${daysGap} days</strong>:
                                            </p>
                                            <div style="background: #ffffff; padding: 16px; border-radius: 6px; border: 1px solid #fed7aa; margin: 16px 0;">
                                                <p style="margin: 4px 0;"><strong>Employee:</strong> ${escapeHtml(employeeName)} ${employeeCode ? `(${escapeHtml(employeeCode)})` : ''}</p>
                                                <p style="margin: 4px 0;"><strong>Leave Type:</strong> ${escapeHtml(leave?.leaveType || 'Leave')}</p>
                                                <p style="margin: 4px 0;"><strong>Duration:</strong> ${formatDate(leave?.startDate)} to ${formatDate(leave?.endDate)} (${leaveDaysLabel(leave)})</p>
                                                <p style="margin: 4px 0;"><strong>Reason:</strong> ${escapeHtml(leave?.reason || 'N/A')}</p>
                                                <p style="margin: 4px 0;"><strong>Submitted On:</strong> ${formatDate(leave?.appliedOn || leave?.createdAt || new Date())}</p>
                                            </div>
                                            <p style="margin-top: 20px;">
                                                ${link ? `<p style="margin-top: 20px;">
                <a href="${escapeHtml(link)}" style="background: #c2410c; color: #ffffff; padding: 11px 22px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Take Action Now</a>
            </p>
            </p>` : ''}
                                                <div style="margin-top: 28px; padding-top: 12px; border-top: 1px solid #fed7aa; font-size: 11px; color: #9a3412;">
                                                    This is an automated reminder from the Sonashi HRMS system.
                                                </div>
                                        </div>
                                `;
    `;

                                const subject = `Reminder: Pending Leave Approval(${daysGap} Days Awaiting Action) – ${employeeName} `;
                                return { subject, html };
                            }
                            const subject = `Reminder: Pending Leave Approval(${daysGap} Days Awaiting Action) – ${employeeName} `;
                            const subject = `Reminder: Pending Leave Approval (${daysGap} Days Awaiting Action) – ${employeeName}`;
                            return { subject, html };
                        }

                        /** Subject + HTML for Employee Leave Approval Confirmation */
                        function buildEmployeeApprovalConfirmationEmail(leave, { managerName = '', remarks = '' } = {}) {
                            const employeeName = leave?.employeeName || 'Employee';
                            const link = leaveManagementUrl();
                            /** Subject + HTML for Employee Leave Approval Confirmation */
                            function buildEmployeeApprovalConfirmationEmail(leave, { managerName = '', remarks = '' } = {}) {
                                const employeeName = leave?.employeeName || 'Employee';
                                const link = leaveManagementUrl();

                                const html = `
                                        const html = `
                                const html = `
        <div style="font-family: Arial, sans-serif; padding: 24px; max-width: 600px; border: 1px solid #bbf7d0; border-radius: 8px; background: #f0fdf4;">
            <div style="border-bottom: 2px solid #16a34a; padding-bottom: 12px; margin-bottom: 16px;">
                <h2 style="color: #15803d; margin: 0; font-size: 20px;">Leave Request Approved!</h2>
            </div>
            <p style="color: #333; font-size: 14px; line-height: 1.5;">
                Dear <strong>${escapeHtml(employeeName)}</strong>,<br/>
                We are pleased to inform you that your leave request has been <strong>approved</strong>${managerName ? ` by <strong>${escapeHtml(managerName)}</strong>` : ''}.
            </p>
            <div style="background: #ffffff; padding: 16px; border-radius: 6px; border: 1px solid #bbf7d0; margin: 16px 0;">
                <p style="margin: 4px 0;"><strong>Leave Type:</strong> ${escapeHtml(leave?.leaveType || 'Leave')}</p>
                <p style="margin: 4px 0;"><strong>Period:</strong> ${formatDate(leave?.startDate)} to ${formatDate(leave?.endDate)} (${leaveDaysLabel(leave)})</p>
                <p style="margin: 4px 0;"><strong>Reason:</strong> ${escapeHtml(leave?.reason || 'N/A')}</p>
                ${remarks ? `<p style="margin: 4px 0;"><strong>Manager Remarks:</strong> ${escapeHtml(remarks)}</p>` : ''}
                <p style="margin: 4px 0;"><strong>Status:</strong> <span style="color: #15803d; font-weight: bold;">Approved</span></p>
            </div>
            ${link ? `<p><a href="${escapeHtml(link)}" style="background: #16a34a; color: #ffffff; padding: 10px 20px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">View in HRMS</a></p>` : ''}
            <div style="margin-top: 28px; padding-top: 12px; border-top: 1px solid #bbf7d0; font-size: 11px; color: #166534;">
                This is an automated confirmation from the Sonashi HRMS system.
            </div>
        </div>
    `;

                                const subject = `Leave Request Approved – ${employeeName} (${leave?.leaveType || 'Leave'})`;
                                return { subject, html };
                            }
                            const subject = `Leave Request Approved – ${employeeName} (${leave?.leaveType || 'Leave'})`;
                            return { subject, html };
                        }
                        const subject = `Leave Request Approved – ${employeeName} (${leave?.leaveType || 'Leave'})`;
                        return { subject, html };
                    }

                    /**
                     * Sends approval request emails exclusively to the selected Approval Manager(s).
                     */
                    async function sendApprovalManagerRequestEmail(leave, options = {}) {
                        const leaveId = String(leave?._id || '');
                        if (!leave) return { skipped: 'no_leave' };
                        async function sendApprovalManagerRequestEmail(leave, options = {}) {
                            const leaveId = String(leave?._id || '');
                            if (!leave) return { skipped: 'no_leave' };
                            /**
                             * Sends approval request emails exclusively to the selected Approval Manager(s).
                             */
                            async function sendApprovalManagerRequestEmail(leave, options = {}) {
                                const leaveId = String(leave?._id || '');
                                if (!leave) return { skipped: 'no_leave' };
                                /**
                                 * Sends approval request emails exclusively to the selected Approval Manager(s).
                                 */
                                async function sendApprovalManagerRequestEmail(leave, options = {}) {
                                    const leaveId = String(leave?._id || '');
                                    if (!leave) return { skipped: 'no_leave' };

                                    const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
                                    const EmployeeModel = options.EmployeeModel || Employee;
                                    const UserModel = options.UserModel || User;
                                    const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
                                    const EmployeeModel = options.EmployeeModel || Employee;
                                    const UserModel = options.UserModel || User;
                                    const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
                                    const EmployeeModel = options.EmployeeModel || Employee;
                                    const UserModel = options.UserModel || User;
                                    const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
                                    const EmployeeModel = options.EmployeeModel || Employee;
                                    const UserModel = options.UserModel || User;

                                    const managers = await resolveApprovalManagerRecipients(leave, { EmployeeModel, UserModel });
                                    if (!managers || managers.length === 0) {
                                        console.warn(`[Leave] No approval manager email resolved for leave ${leaveId}`);
                                        return { skipped: 'no_manager_recipients' };
                                        const msg = 'No approval manager email resolved';
                                        console.warn(`[Leave] ${msg} for leave ${leaveId}`);
                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                            try {
                                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                    $set: { 'adminLeaveNotifications.lastError': msg }
                                                });
                                            } catch (_) { }
                                        }
                                        return { skipped: 'no_manager_recipients', error: msg };
                                    }
                                    const managers = await resolveApprovalManagerRecipients(leave, { EmployeeModel, UserModel });
                                    if (!managers || managers.length === 0) {
                                        const msg = 'No approval manager email resolved';
                                        console.warn(`[Leave] ${msg} for leave ${leaveId}`);
                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                            try {
                                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                    $set: { 'adminLeaveNotifications.lastError': msg }
                                                });
                                            } catch (_) { }
                                        }
                                        return { skipped: 'no_manager_recipients', error: msg };
                                    }
                                    const managers = await resolveApprovalManagerRecipients(leave, { EmployeeModel, UserModel });
                                    if (!managers || managers.length === 0) {
                                        const msg = 'No approval manager email resolved';
                                        console.warn(`[Leave] ${msg} for leave ${leaveId}`);
                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                            try {
                                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                    $set: { 'adminLeaveNotifications.lastError': msg }
                                                });
                                            } catch (_) { }
                                        }
                                        return { skipped: 'no_manager_recipients', error: msg };
                                    }
                                    const managers = await resolveApprovalManagerRecipients(leave, { EmployeeModel, UserModel });
                                    if (!managers || managers.length === 0) {
                                        const msg = 'No approval manager email resolved';
                                        console.warn(`[Leave] ${msg} for leave ${leaveId}`);
                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                            try {
                                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                    $set: { 'adminLeaveNotifications.lastError': msg }
                                                });
                                            } catch (_) { }
                                        }
                                        return { skipped: 'no_manager_recipients', error: msg };
                                    }

                                    const transporter = options.transporter || getLeaveTransporter();
                                    const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                                    if (!transporter) {
                                        console.warn(`[Leave] Email transporter not configured for approval request ${leaveId}`);
                                        return { skipped: 'no_transporter' };
                                        const msg = 'SMTP transporter unavailable or missing credentials';
                                        console.warn(`[Leave] ${msg} for approval request ${leaveId}`);
                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                            try {
                                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                    $set: { 'adminLeaveNotifications.lastError': msg }
                                                });
                                            } catch (_) { }
                                        }
                                        return { skipped: 'no_transporter', error: msg };
                                    }
                                    const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                                    if (!transporter) {
                                        const msg = 'SMTP transporter unavailable or missing credentials';
                                        console.warn(`[Leave] ${msg} for approval request ${leaveId}`);
                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                            try {
                                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                    $set: { 'adminLeaveNotifications.lastError': msg }
                                                });
                                            } catch (_) { }
                                        }
                                        return { skipped: 'no_transporter', error: msg };
                                    }
                                    const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                                    if (!transporter) {
                                        const msg = 'SMTP transporter unavailable or missing credentials';
                                        console.warn(`[Leave] ${msg} for approval request ${leaveId}`);
                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                            try {
                                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                    $set: { 'adminLeaveNotifications.lastError': msg }
                                                });
                                            } catch (_) { }
                                        }
                                        return { skipped: 'no_transporter', error: msg };
                                    }
                                    const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                                    if (!transporter) {
                                        const msg = 'SMTP transporter unavailable or missing credentials';
                                        console.warn(`[Leave] ${msg} for approval request ${leaveId}`);
                                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                            try {
                                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                                    $set: { 'adminLeaveNotifications.lastError': msg }
                                                });
                                            } catch (_) { }
                                        }
                                        return { skipped: 'no_transporter', error: msg };
                                    }

                                    const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
                                    const sent = [];
                                    const failed = [];
                                    const errors = [];
                                    const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
                                    const sent = [];
                                    const failed = [];
                                    const errors = [];
                                    const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
                                    const sent = [];
                                    const failed = [];
                                    const errors = [];
                                    const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
                                    const sent = [];
                                    const failed = [];
                                    const errors = [];

                                    for (const mgr of managers) {
                                        try {
                                            const { subject, html } = buildLeaveApprovalRequestEmail(leave, mgr.name);
                                            await transporter.sendMail({
                                                from: sender,
                                                to: mgr.email,
                                                subject,
                                                html,
                                            });
                                            const { subject, html } = buildLeaveApprovalRequestEmail(leave, mgr.name);
                                            const mailRes = await sendMailChecked(transporter, {
                                                from: sender,
                                                to: mgr.email,
                                                subject,
                                                html,
                                            });
                                            if (mailRes.ok) {
                                                console.log(`[Leave] Approval request email sent for ${leaveId} to approval manager ${mgr.email}`);
                                                sent.push(mgr.email);
                                            } catch (err) {
                                                console.error(`[Leave] Approval email to ${mgr.email} failed:`, err?.message || err);
                                            } else {
                                                console.error(`[Leave] Approval email to ${mgr.email} failed:`, mailRes.error);
                                                failed.push(mgr.email);
                                                errors.push(`${mgr.email}: ${mailRes.error}`);
                                            }
                                        }
    for (const mgr of managers) {
                                            const { subject, html } = buildLeaveApprovalRequestEmail(leave, mgr.name);
                                            const mailRes = await sendMailChecked(transporter, {
                                                from: sender,
                                                to: mgr.email,
                                                subject,
                                                html,
                                            });
                                            if (mailRes.ok) {
                                                console.log(`[Leave] Approval request email sent for ${leaveId} to approval manager ${mgr.email}`);
                                                sent.push(mgr.email);
                                            } else {
                                                console.error(`[Leave] Approval email to ${mgr.email} failed:`, mailRes.error);
                                                failed.push(mgr.email);
                                                errors.push(`${mgr.email}: ${mailRes.error}`);
                                            }
                                        }
                                        const { subject, html } = buildLeaveApprovalRequestEmail(leave, mgr.name);
                                        const mailRes = await sendMailChecked(transporter, {
                                            from: sender,
                                            to: mgr.email,
                                            subject,
                                            html,
                                        });
                                        if (mailRes.ok) {
                                            console.log(`[Leave] Approval request email sent for ${leaveId} to approval manager ${mgr.email}`);
                                            sent.push(mgr.email);
                                        } else {
                                            console.error(`[Leave] Approval email to ${mgr.email} failed:`, mailRes.error);
                                            failed.push(mgr.email);
                                            errors.push(`${mgr.email}: ${mailRes.error}`);
                                        }
                                    }
                                    const { subject, html } = buildLeaveApprovalRequestEmail(leave, mgr.name);
                                    const mailRes = await sendMailChecked(transporter, {
                                        from: sender,
                                        to: mgr.email,
                                        subject,
                                        html,
                                    });
                                    if (mailRes.ok) {
                                        console.log(`[Leave] Approval request email sent for ${leaveId} to approval manager ${mgr.email}`);
                                        sent.push(mgr.email);
                                    } else {
                                        console.error(`[Leave] Approval email to ${mgr.email} failed:`, mailRes.error);
                                        failed.push(mgr.email);
                                        errors.push(`${mgr.email}: ${mailRes.error}`);
                                    }
                                }

                                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                    try {
                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                            $set: {
                                                'adminLeaveNotifications.submissionEmailSent': sent.length > 0,
                                                'adminLeaveNotifications.submissionEmailSentAt': new Date(),
                                                'adminLeaveNotifications.submissionEmailRecipient': sent.join(', '),
                                            }
                                        });
                                        const updateDoc = {
                                            'adminLeaveNotifications.lastError': failed.length > 0 ? errors.join('; ') : '',
                                        };
                                        if (sent.length > 0) {
                                            updateDoc['adminLeaveNotifications.submissionEmailSent'] = true;
                                            updateDoc['adminLeaveNotifications.submissionEmailSentAt'] = new Date();
                                            updateDoc['adminLeaveNotifications.submissionEmailRecipient'] = sent.join(', ');
                                        }
                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, { $set: updateDoc });
                                    } catch (_) { }
                                }
                                try {
                                    const updateDoc = {
                                        'adminLeaveNotifications.lastError': failed.length > 0 ? errors.join('; ') : '',
                                    };
                                    if (sent.length > 0) {
                                        updateDoc['adminLeaveNotifications.submissionEmailSent'] = true;
                                        updateDoc['adminLeaveNotifications.submissionEmailSentAt'] = new Date();
                                        updateDoc['adminLeaveNotifications.submissionEmailRecipient'] = sent.join(', ');
                                    }
                                    await LeaveRequestModel.findByIdAndUpdate(leaveId, { $set: updateDoc });
                                } catch (_) { }
                            }
                            if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                try {
                                    const updateDoc = {
                                        'adminLeaveNotifications.lastError': failed.length > 0 ? errors.join('; ') : '',
                                    };
                                    if (sent.length > 0) {
                                        updateDoc['adminLeaveNotifications.submissionEmailSent'] = true;
                                        updateDoc['adminLeaveNotifications.submissionEmailSentAt'] = new Date();
                                        updateDoc['adminLeaveNotifications.submissionEmailRecipient'] = sent.join(', ');
                                    }
                                    await LeaveRequestModel.findByIdAndUpdate(leaveId, { $set: updateDoc });
                                } catch (_) { }
                            }
                            if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                try {
                                    const updateDoc = {
                                        'adminLeaveNotifications.lastError': failed.length > 0 ? errors.join('; ') : '',
                                    };
                                    if (sent.length > 0) {
                                        updateDoc['adminLeaveNotifications.submissionEmailSent'] = true;
                                        updateDoc['adminLeaveNotifications.submissionEmailSentAt'] = new Date();
                                        updateDoc['adminLeaveNotifications.submissionEmailRecipient'] = sent.join(', ');
                                    }
                                    await LeaveRequestModel.findByIdAndUpdate(leaveId, { $set: updateDoc });
                                } catch (_) { }
                            }

                            return { sent, failed };
                            return { sent, failed, errors };
                        }
                        return { sent, failed, errors };
                    }
                    return { sent, failed, errors };
                }
                return { sent, failed, errors };
            }

            /**
             * Sends an automated reminder email to the Approval Manager(s) for pending leaves.
             */
            async function sendPendingLeaveReminderEmail(leave, daysGap, options = {}) {
                const leaveId = String(leave?._id || '');
                if (!leave) return { skipped: 'no_leave' };
                if (leave.status && leave.status !== 'Pending') {
                    return { skipped: 'not_pending' };
                }
                /**
                 * Sends an automated reminder email to the Approval Manager(s) for pending leaves.
                 */
                async function sendPendingLeaveReminderEmail(leave, daysGap, options = {}) {
                    const leaveId = String(leave?._id || '');
                    if (!leave) return { skipped: 'no_leave' };
                    if (leave.status && leave.status !== 'Pending') {
                        return { skipped: 'not_pending' };
                    }
                    /**
                     * Sends an automated reminder email to the Approval Manager(s) for pending leaves.
                     */
                    async function sendPendingLeaveReminderEmail(leave, daysGap, options = {}) {
                        const leaveId = String(leave?._id || '');
                        if (!leave) return { skipped: 'no_leave' };
                        if (leave.status && leave.status !== 'Pending') {
                            return { skipped: 'not_pending' };
                        }
                        /**
                         * Sends an automated reminder email to the Approval Manager(s) for pending leaves.
                         */
                        async function sendPendingLeaveReminderEmail(leave, daysGap, options = {}) {
                            const leaveId = String(leave?._id || '');
                            if (!leave) return { skipped: 'no_leave' };
                            if (leave.status && leave.status !== 'Pending') {
                                return { skipped: 'not_pending' };
                            }

                            const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
                            const EmployeeModel = options.EmployeeModel || Employee;
                            const UserModel = options.UserModel || User;
                            const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
                            const EmployeeModel = options.EmployeeModel || Employee;
                            const UserModel = options.UserModel || User;
                            const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
                            const EmployeeModel = options.EmployeeModel || Employee;
                            const UserModel = options.UserModel || User;
                            const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
                            const EmployeeModel = options.EmployeeModel || Employee;
                            const UserModel = options.UserModel || User;

                            const managers = await resolveApprovalManagerRecipients(leave, { EmployeeModel, UserModel });
                            const allManagers = await resolveApprovalManagerRecipients(leave, { EmployeeModel, UserModel });
                            // Skip any manager who has already responded if managerApprovalResponses is populated
                            const respondedEmails = new Set(
                                (Array.isArray(leave.managerApprovalResponses) ? leave.managerApprovalResponses : [])
                                    .filter((r) => r && r.action && r.action !== 'Pending')
                                    .map((r) => String(r.managerEmail || '').trim().toLowerCase())
                                    .filter(Boolean)
                            );
                            const managers = allManagers.filter((m) => !respondedEmails.has(String(m.email || '').trim().toLowerCase()));
                            if (!managers || managers.length === 0) return { skipped: 'no_managers' };
                            const allManagers = await resolveApprovalManagerRecipients(leave, { EmployeeModel, UserModel });
                            // Skip any manager who has already responded if managerApprovalResponses is populated
                            const respondedEmails = new Set(
                                (Array.isArray(leave.managerApprovalResponses) ? leave.managerApprovalResponses : [])
                                    .filter((r) => r && r.action && r.action !== 'Pending')
                                    .map((r) => String(r.managerEmail || '').trim().toLowerCase())
                                    .filter(Boolean)
                            );
                            const managers = allManagers.filter((m) => !respondedEmails.has(String(m.email || '').trim().toLowerCase()));
                            if (!managers || managers.length === 0) return { skipped: 'no_managers' };
                            const allManagers = await resolveApprovalManagerRecipients(leave, { EmployeeModel, UserModel });
                            // Skip any manager who has already responded if managerApprovalResponses is populated
                            const respondedEmails = new Set(
                                (Array.isArray(leave.managerApprovalResponses) ? leave.managerApprovalResponses : [])
                                    .filter((r) => r && r.action && r.action !== 'Pending')
                                    .map((r) => String(r.managerEmail || '').trim().toLowerCase())
                                    .filter(Boolean)
                            );
                            const managers = allManagers.filter((m) => !respondedEmails.has(String(m.email || '').trim().toLowerCase()));
                            if (!managers || managers.length === 0) return { skipped: 'no_managers' };
                            const allManagers = await resolveApprovalManagerRecipients(leave, { EmployeeModel, UserModel });
                            // Skip any manager who has already responded if managerApprovalResponses is populated
                            const respondedEmails = new Set(
                                (Array.isArray(leave.managerApprovalResponses) ? leave.managerApprovalResponses : [])
                                    .filter((r) => r && r.action && r.action !== 'Pending')
                                    .map((r) => String(r.managerEmail || '').trim().toLowerCase())
                                    .filter(Boolean)
                            );
                            const managers = allManagers.filter((m) => !respondedEmails.has(String(m.email || '').trim().toLowerCase()));
                            if (!managers || managers.length === 0) return { skipped: 'no_managers' };

                            const transporter = options.transporter || getLeaveTransporter();
                            if (!transporter) return { skipped: 'no_transporter' };
                            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                            if (!transporter) {
                                const msg = 'SMTP transporter unavailable or missing credentials';
                                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                    try {
                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                            $set: { 'adminLeaveNotifications.lastError': msg }
                                        });
                                    } catch (_) { }
                                }
                                return { skipped: 'no_transporter', error: msg };
                            }
                            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                            if (!transporter) {
                                const msg = 'SMTP transporter unavailable or missing credentials';
                                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                    try {
                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                            $set: { 'adminLeaveNotifications.lastError': msg }
                                        });
                                    } catch (_) { }
                                }
                                return { skipped: 'no_transporter', error: msg };
                            }
                            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                            if (!transporter) {
                                const msg = 'SMTP transporter unavailable or missing credentials';
                                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                    try {
                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                            $set: { 'adminLeaveNotifications.lastError': msg }
                                        });
                                    } catch (_) { }
                                }
                                return { skipped: 'no_transporter', error: msg };
                            }
                            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
                            if (!transporter) {
                                const msg = 'SMTP transporter unavailable or missing credentials';
                                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                    try {
                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                            $set: { 'adminLeaveNotifications.lastError': msg }
                                        });
                                    } catch (_) { }
                                }
                                return { skipped: 'no_transporter', error: msg };
                            }

                            const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
                            const sent = [];
                            const failed = [];
                            const errors = [];
                            const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
                            const sent = [];
                            const failed = [];
                            const errors = [];
                            const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
                            const sent = [];
                            const failed = [];
                            const errors = [];
                            const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
                            const sent = [];
                            const failed = [];
                            const errors = [];

                            for (const mgr of managers) {
                                try {
                                    const { subject, html } = buildLeaveReminderEmail(leave, daysGap, mgr.name);
                                    await transporter.sendMail({
                                        from: sender,
                                        to: mgr.email,
                                        subject,
                                        html,
                                    });
                                    const { subject, html } = buildLeaveReminderEmail(leave, daysGap, mgr.name);
                                    const mailRes = await sendMailChecked(transporter, {
                                        from: sender,
                                        to: mgr.email,
                                        subject,
                                        html,
                                    });
                                    if (mailRes.ok) {
                                        sent.push(mgr.email);
                                    } catch (err) {
                                        console.error(`[Leave Reminder] Error sending reminder to ${mgr.email}:`, err?.message || err);
                                    } else {
                                        console.error(`[Leave Reminder] Error sending reminder to ${mgr.email}:`, mailRes.error);
                                        failed.push(mgr.email);
                                        errors.push(`${mgr.email}: ${mailRes.error}`);
                                    }
                                }
    for (const mgr of managers) {
                                    const { subject, html } = buildLeaveReminderEmail(leave, daysGap, mgr.name);
                                    const mailRes = await sendMailChecked(transporter, {
                                        from: sender,
                                        to: mgr.email,
                                        subject,
                                        html,
                                    });
                                    if (mailRes.ok) {
                                        sent.push(mgr.email);
                                    } else {
                                        console.error(`[Leave Reminder] Error sending reminder to ${mgr.email}:`, mailRes.error);
                                        failed.push(mgr.email);
                                        errors.push(`${mgr.email}: ${mailRes.error}`);
                                    }
                                }
                                const { subject, html } = buildLeaveReminderEmail(leave, daysGap, mgr.name);
                                const mailRes = await sendMailChecked(transporter, {
                                    from: sender,
                                    to: mgr.email,
                                    subject,
                                    html,
                                });
                                if (mailRes.ok) {
                                    sent.push(mgr.email);
                                } else {
                                    console.error(`[Leave Reminder] Error sending reminder to ${mgr.email}:`, mailRes.error);
                                    failed.push(mgr.email);
                                    errors.push(`${mgr.email}: ${mailRes.error}`);
                                }
                            }
                            const { subject, html } = buildLeaveReminderEmail(leave, daysGap, mgr.name);
                            const mailRes = await sendMailChecked(transporter, {
                                from: sender,
                                to: mgr.email,
                                subject,
                                html,
                            });
                            if (mailRes.ok) {
                                sent.push(mgr.email);
                            } else {
                                console.error(`[Leave Reminder] Error sending reminder to ${mgr.email}:`, mailRes.error);
                                failed.push(mgr.email);
                                errors.push(`${mgr.email}: ${mailRes.error}`);
                            }
                        }

                        if (sent.length > 0 && leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                            try {
                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                    $addToSet: { approvalReminderSentDays: daysGap },
                                    $set: {
                                        lastApprovalReminderAt: new Date(),
                                        'adminLeaveNotifications.lastError': failed.length > 0 ? errors.join('; ') : '',
                                    },
                                    $push: {
                                        approvalReminderHistory: {
                                            sentAt: new Date(),
                                            daysGap,
                                            recipients: sent,
                                        }
                                    }
                                });
                            } catch (_) { }
                        } else if (failed.length > 0 && leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                            try {
                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                    $set: { 'adminLeaveNotifications.lastError': errors.join('; ') }
                                });
                            } catch (_) { }
                        }
                        try {
                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                $addToSet: { approvalReminderSentDays: daysGap },
                                $set: {
                                    lastApprovalReminderAt: new Date(),
                                    'adminLeaveNotifications.lastError': failed.length > 0 ? errors.join('; ') : '',
                                },
                                $push: {
                                    approvalReminderHistory: {
                                        sentAt: new Date(),
                                        daysGap,
                                        recipients: sent,
                                    }
                                }
                            });
                        } catch (_) { }
                    } else if (failed.length > 0 && leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                        try {
                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                $set: { 'adminLeaveNotifications.lastError': errors.join('; ') }
                            });
                        } catch (_) { }
                    }
                    if (sent.length > 0 && leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                        try {
                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                $addToSet: { approvalReminderSentDays: daysGap },
                                $set: {
                                    lastApprovalReminderAt: new Date(),
                                    'adminLeaveNotifications.lastError': failed.length > 0 ? errors.join('; ') : '',
                                },
                                $push: {
                                    approvalReminderHistory: {
                                        sentAt: new Date(),
                                        daysGap,
                                        recipients: sent,
                                    }
                                }
                            });
                        } catch (_) { }
                    } else if (failed.length > 0 && leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                        try {
                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                $set: { 'adminLeaveNotifications.lastError': errors.join('; ') }
                            });
                        } catch (_) { }
                    }
                    if (sent.length > 0 && leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                        try {
                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                $addToSet: { approvalReminderSentDays: daysGap },
                                $set: {
                                    lastApprovalReminderAt: new Date(),
                                    'adminLeaveNotifications.lastError': failed.length > 0 ? errors.join('; ') : '',
                                },
                                $push: {
                                    approvalReminderHistory: {
                                        sentAt: new Date(),
                                        daysGap,
                                        recipients: sent,
                                    }
                                }
                            });
                        } catch (_) { }
                    } else if (failed.length > 0 && leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                        try {
                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                $set: { 'adminLeaveNotifications.lastError': errors.join('; ') }
                            });
                        } catch (_) { }
                    }

                    return { sent, daysGap };
                    return { sent, failed, errors, daysGap };
                }
                return { sent, failed, errors, daysGap };
            }
            return { sent, failed, errors, daysGap };
        }
        return { sent, failed, errors, daysGap };
    }

    /**
     * Checks all Pending leave requests and sends 3-day and 7-day reminders to Approval Manager(s).
     * Checks legacy Pending leave requests (without multi-manager managerApprovalResponses)
     * and sends 3-day and 7-day reminders to Approval Manager(s).
     * Multi-manager requests with managerApprovalResponses are handled exclusively by
     * sendThreeDayPendingReminders() to avoid duplicate reminders.
     */
    async function checkAndSendPendingLeaveReminders(options = {}) {
        const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
        const now = new Date();
        const MS_PER_DAY = 1000 * 60 * 60 * 24;
        /**
         * Checks legacy Pending leave requests (without multi-manager managerApprovalResponses)
         * and sends 3-day and 7-day reminders to Approval Manager(s).
         * Multi-manager requests with managerApprovalResponses are handled exclusively by
         * sendThreeDayPendingReminders() to avoid duplicate reminders.
         */
        async function checkAndSendPendingLeaveReminders(options = {}) {
            const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
            const now = new Date();
            const MS_PER_DAY = 1000 * 60 * 60 * 24;
            /**
             * Checks legacy Pending leave requests (without multi-manager managerApprovalResponses)
             * and sends 3-day and 7-day reminders to Approval Manager(s).
             * Multi-manager requests with managerApprovalResponses are handled exclusively by
             * sendThreeDayPendingReminders() to avoid duplicate reminders.
             */
            async function checkAndSendPendingLeaveReminders(options = {}) {
                const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
                const now = new Date();
                const MS_PER_DAY = 1000 * 60 * 60 * 24;

                try {
                    const pendingLeaves = await execQuery(LeaveRequestModel.find({ status: 'Pending' }));
                    const results = [];
                    try {
                        const pendingLeaves = await execQuery(LeaveRequestModel.find({ status: 'Pending' }));
                        const results = [];
                        try {
                            const pendingLeaves = await execQuery(LeaveRequestModel.find({ status: 'Pending' }));
                            const results = [];

                            for (const leave of (pendingLeaves || [])) {
                                // Defer workflow-managed multi-manager leaves to sendThreeDayPendingReminders()
                                if (Array.isArray(leave.managerApprovalResponses) && leave.managerApprovalResponses.length > 0) {
                                    continue;
                                }
                                for (const leave of (pendingLeaves || [])) {
                                    // Defer workflow-managed multi-manager leaves to sendThreeDayPendingReminders()
                                    if (Array.isArray(leave.managerApprovalResponses) && leave.managerApprovalResponses.length > 0) {
                                        continue;
                                    }
                                    for (const leave of (pendingLeaves || [])) {
                                        // Defer workflow-managed multi-manager leaves to sendThreeDayPendingReminders()
                                        if (Array.isArray(leave.managerApprovalResponses) && leave.managerApprovalResponses.length > 0) {
                                            continue;
                                        }

                                        const appliedDate = leave.appliedOn ? new Date(leave.appliedOn) : (leave.createdAt ? new Date(leave.createdAt) : null);
                                        if (!appliedDate || isNaN(appliedDate.getTime())) continue;
                                        const appliedDate = leave.appliedOn ? new Date(leave.appliedOn) : (leave.createdAt ? new Date(leave.createdAt) : null);
                                        if (!appliedDate || isNaN(appliedDate.getTime())) continue;
                                        const appliedDate = leave.appliedOn ? new Date(leave.appliedOn) : (leave.createdAt ? new Date(leave.createdAt) : null);
                                        if (!appliedDate || isNaN(appliedDate.getTime())) continue;

                                        const daysDiff = Math.floor((now.getTime() - appliedDate.getTime()) / MS_PER_DAY);
                                        const sentDays = leave.approvalReminderSentDays || [];
                                        const daysDiff = Math.floor((now.getTime() - appliedDate.getTime()) / MS_PER_DAY);
                                        const sentDays = leave.approvalReminderSentDays || [];
                                        const daysDiff = Math.floor((now.getTime() - appliedDate.getTime()) / MS_PER_DAY);
                                        const sentDays = leave.approvalReminderSentDays || [];

                                        if (daysDiff >= 7 && !sentDays.includes(7)) {
                                            const res = await sendPendingLeaveReminderEmail(leave, 7, options);
                                            results.push({ leaveId: leave._id, reminder: 7, res });
                                        } else if (daysDiff >= 3 && !sentDays.includes(3)) {
                                            const res = await sendPendingLeaveReminderEmail(leave, 3, options);
                                            results.push({ leaveId: leave._id, reminder: 3, res });
                                        }
                                    }
                                    return results;
                                } catch (err) {
                                    console.error('[Leave Reminder] Error checking pending leave reminders:', err?.message || err);
                                    return [];
                                }
                            }
                            if (daysDiff >= 7 && !sentDays.includes(7)) {
                                const res = await sendPendingLeaveReminderEmail(leave, 7, options);
                                results.push({ leaveId: leave._id, reminder: 7, res });
                            } else if (daysDiff >= 3 && !sentDays.includes(3)) {
                                const res = await sendPendingLeaveReminderEmail(leave, 3, options);
                                results.push({ leaveId: leave._id, reminder: 3, res });
                            }
                        }
                const res = await sendPendingLeaveReminderEmail(leave, 7, options);
                        results.push({ leaveId: leave._id, reminder: 7, res });
                    } else if (daysDiff >= 3 && !sentDays.includes(3)) {
                        const res = await sendPendingLeaveReminderEmail(leave, 3, options);
                        results.push({ leaveId: leave._id, reminder: 3, res });
                    }
                }
        return results;
            } catch (err) {
                console.error('[Leave Reminder] Error checking pending leave reminders:', err?.message || err);
                return [];
            }
        }
    } catch (err) {
        console.error('[Leave Reminder] Error checking pending leave reminders:', err?.message || err);
        return [];
    }
}

/**
 * Sends approval confirmation email to the employee once a manager approves the request.
 */
async function sendLeaveApprovalConfirmationToEmployee(leave, options = {}) {
    const leaveId = String(leave?._id || '');
    if (!leave) return { skipped: 'no_leave' };
    /**
     * Sends approval confirmation email to the employee once a manager approves the request.
     */
    async function sendLeaveApprovalConfirmationToEmployee(leave, options = {}) {
        const leaveId = String(leave?._id || '');
        if (!leave) return { skipped: 'no_leave' };
        /**
         * Sends approval confirmation email to the employee once a manager approves the request.
         */
        async function sendLeaveApprovalConfirmationToEmployee(leave, options = {}) {
            const leaveId = String(leave?._id || '');
            if (!leave) return { skipped: 'no_leave' };

            if (leave.employeeApprovalEmailSent) {
                console.log(`[Leave] Employee approval confirmation already sent for ${leaveId}. Skipping duplicate.`);
                return { skipped: 'already_sent' };
            }
            if (leave.employeeApprovalEmailSent) {
                console.log(`[Leave] Employee approval confirmation already sent for ${leaveId}. Skipping duplicate.`);
                return { skipped: 'already_sent' };
            }
            if (leave.employeeApprovalEmailSent) {
                console.log(`[Leave] Employee approval confirmation already sent for ${leaveId}. Skipping duplicate.`);
                return { skipped: 'already_sent' };
            }

            const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
            const EmployeeModel = options.EmployeeModel || Employee;
            const UserModel = options.UserModel || User;
            const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
            const EmployeeModel = options.EmployeeModel || Employee;
            const UserModel = options.UserModel || User;
            const LeaveRequestModel = options.LeaveRequestModel || LeaveRequest;
            const EmployeeModel = options.EmployeeModel || Employee;
            const UserModel = options.UserModel || User;

            let employeeEmail = null;
            let employeeName = leave.employeeName || 'Employee';
            let employeeEmail = null;
            let employeeName = leave.employeeName || 'Employee';
            let employeeEmail = null;
            let employeeName = leave.employeeName || 'Employee';

            // 1. Direct email on leave object
            if (isValidEmail(leave.emailId)) {
                employeeEmail = leave.emailId.trim().toLowerCase();
            }
            // 1. Direct email on leave object
            if (isValidEmail(leave.emailId)) {
                employeeEmail = leave.emailId.trim().toLowerCase();
            }
            // 1. Direct email on leave object
            if (isValidEmail(leave.emailId)) {
                employeeEmail = leave.emailId.trim().toLowerCase();
            }

            // 2. Lookup via Employee record
            if (!employeeEmail) {
                try {
                    let emp = null;
                    if (leave.employeeRecordId) {
                        emp = await execQuery(EmployeeModel.findById(leave.employeeRecordId));
                    } else if (leave.employeeId) {
                        emp = await execQuery(EmployeeModel.findOne({ employeeId: leave.employeeId }));
                    } else if (leave.employeeName) {
                        emp = await execQuery(EmployeeModel.findOne({
                            employeeName: new RegExp(`^${escapeRegex(leave.employeeName.trim())}$`, 'i')
                        }));
                    }
                    if (isValidEmail(emp?.emailId)) {
                        employeeEmail = emp.emailId.trim().toLowerCase();
                        employeeName = emp.employeeName || employeeName;
                    }
                } catch (_) { }
            }
            // 2. Lookup via Employee record
            if (!employeeEmail) {
                try {
                    let emp = null;
                    if (leave.employeeRecordId) {
                        emp = await execQuery(EmployeeModel.findById(leave.employeeRecordId));
                    } else if (leave.employeeId) {
                        emp = await execQuery(EmployeeModel.findOne({ employeeId: leave.employeeId }));
                    } else if (leave.employeeName) {
                        emp = await execQuery(EmployeeModel.findOne({
                            employeeName: new RegExp(`^${escapeRegex(leave.employeeName.trim())}$`, 'i')
                        }));
                    }
                    if (isValidEmail(emp?.emailId)) {
                        employeeEmail = emp.emailId.trim().toLowerCase();
                        employeeName = emp.employeeName || employeeName;
                    }
                } catch (_) { }
            }
            // 2. Lookup via Employee record
            if (!employeeEmail) {
                try {
                    let emp = null;
                    if (leave.employeeRecordId) {
                        emp = await execQuery(EmployeeModel.findById(leave.employeeRecordId));
                    } else if (leave.employeeId) {
                        emp = await execQuery(EmployeeModel.findOne({ employeeId: leave.employeeId }));
                    } else if (leave.employeeName) {
                        emp = await execQuery(EmployeeModel.findOne({
                            employeeName: new RegExp(`^${escapeRegex(leave.employeeName.trim())}$`, 'i')
                        }));
                    }
                    if (isValidEmail(emp?.emailId)) {
                        employeeEmail = emp.emailId.trim().toLowerCase();
                        employeeName = emp.employeeName || employeeName;
                    }
                } catch (_) { }
            }

            // 3. Lookup via User record
            if (!employeeEmail && leave.employee) {
                try {
                    const user = await execQuery(UserModel.findById(leave.employee));
                    if (isValidEmail(user?.emailId)) {
                        employeeEmail = user.emailId.trim().toLowerCase();
                        employeeName = user.username || employeeName;
                    }
                } catch (_) { }
            }
            // 3. Lookup via User record
            if (!employeeEmail && leave.employee) {
                try {
                    const user = await execQuery(UserModel.findById(leave.employee));
                    if (isValidEmail(user?.emailId)) {
                        employeeEmail = user.emailId.trim().toLowerCase();
                        employeeName = user.username || employeeName;
                    }
                } catch (_) { }
            }
            // 3. Lookup via User record
            if (!employeeEmail && leave.employee) {
                try {
                    const user = await execQuery(UserModel.findById(leave.employee));
                    if (isValidEmail(user?.emailId)) {
                        employeeEmail = user.emailId.trim().toLowerCase();
                        employeeName = user.username || employeeName;
                    }
                } catch (_) { }
            }

            if (!employeeEmail) {
                console.warn(`[Leave] No email resolved for employee ${leave.employeeName} (${leaveId})`);
                return { skipped: 'no_employee_email' };
                const msg = `No valid email resolved for employee ${leave.employeeName || leaveId}`;
                console.warn(`[Leave] ${msg}`);
                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                    try {
                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                            $set: { 'adminLeaveNotifications.lastError': msg }
                        });
                    } catch (_) { }
                }
                return { skipped: 'no_employee_email', error: msg };
            }
            if (!employeeEmail) {
                const msg = `No valid email resolved for employee ${leave.employeeName || leaveId}`;
                console.warn(`[Leave] ${msg}`);
                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                    try {
                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                            $set: { 'adminLeaveNotifications.lastError': msg }
                        });
                    } catch (_) { }
                }
                return { skipped: 'no_employee_email', error: msg };
            }
            if (!employeeEmail) {
                const msg = `No valid email resolved for employee ${leave.employeeName || leaveId}`;
                console.warn(`[Leave] ${msg}`);
                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                    try {
                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                            $set: { 'adminLeaveNotifications.lastError': msg }
                        });
                    } catch (_) { }
                }
                return { skipped: 'no_employee_email', error: msg };
            }
            if (!employeeEmail) {
                const msg = `No valid email resolved for employee ${leave.employeeName || leaveId}`;
                console.warn(`[Leave] ${msg}`);
                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                    try {
                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                            $set: { 'adminLeaveNotifications.lastError': msg }
                        });
                    } catch (_) { }
                }
                return { skipped: 'no_employee_email', error: msg };
            }

            const transporter = options.transporter || getLeaveTransporter();
            if (!transporter) return { skipped: 'no_transporter' };
            const excludeSet = new Set(
                (Array.isArray(options.excludeRecipients) ? options.excludeRecipients : [])
                    .map((e) => String(e || '').trim().toLowerCase())
                    .filter(Boolean)
            );
            if (excludeSet.has(employeeEmail)) {
                console.log(`[Leave] Employee ${employeeEmail} already received approval email for ${leaveId}. Skipping duplicate.`);
                return { skipped: 'already_notified', recipient: employeeEmail };
            }
            const excludeSet = new Set(
                (Array.isArray(options.excludeRecipients) ? options.excludeRecipients : [])
                    .map((e) => String(e || '').trim().toLowerCase())
                    .filter(Boolean)
            );
            if (excludeSet.has(employeeEmail)) {
                console.log(`[Leave] Employee ${employeeEmail} already received approval email for ${leaveId}. Skipping duplicate.`);
                return { skipped: 'already_notified', recipient: employeeEmail };
            }
            const excludeSet = new Set(
                (Array.isArray(options.excludeRecipients) ? options.excludeRecipients : [])
                    .map((e) => String(e || '').trim().toLowerCase())
                    .filter(Boolean)
            );
            if (excludeSet.has(employeeEmail)) {
                console.log(`[Leave] Employee ${employeeEmail} already received approval email for ${leaveId}. Skipping duplicate.`);
                return { skipped: 'already_notified', recipient: employeeEmail };
            }
            const excludeSet = new Set(
                (Array.isArray(options.excludeRecipients) ? options.excludeRecipients : [])
                    .map((e) => String(e || '').trim().toLowerCase())
                    .filter(Boolean)
            );
            if (excludeSet.has(employeeEmail)) {
                console.log(`[Leave] Employee ${employeeEmail} already received approval email for ${leaveId}. Skipping duplicate.`);
                return { skipped: 'already_notified', recipient: employeeEmail };
            }

            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
            if (!transporter) {
                const msg = 'SMTP transporter unavailable or missing credentials';
                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                    try {
                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                            $set: { 'adminLeaveNotifications.lastError': msg }
                        });
                    } catch (_) { }
                }
                return { skipped: 'no_transporter', error: msg };
            }
            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
            if (!transporter) {
                const msg = 'SMTP transporter unavailable or missing credentials';
                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                    try {
                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                            $set: { 'adminLeaveNotifications.lastError': msg }
                        });
                    } catch (_) { }
                }
                return { skipped: 'no_transporter', error: msg };
            }
            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
            if (!transporter) {
                const msg = 'SMTP transporter unavailable or missing credentials';
                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                    try {
                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                            $set: { 'adminLeaveNotifications.lastError': msg }
                        });
                    } catch (_) { }
                }
                return { skipped: 'no_transporter', error: msg };
            }
            const transporter = options.transporter !== undefined ? options.transporter : getLeaveTransporter();
            if (!transporter) {
                const msg = 'SMTP transporter unavailable or missing credentials';
                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                    try {
                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                            $set: { 'adminLeaveNotifications.lastError': msg }
                        });
                    } catch (_) { }
                }
                return { skipped: 'no_transporter', error: msg };
            }

            const managerName = options.manager?.username || options.managerName || leave.approvalManager || leave.reportingManager || 'Manager';
            const remarks = options.remarks || leave.changeRemarks || '';
            const { subject, html } = buildEmployeeApprovalConfirmationEmail(leave, { managerName, remarks });
            const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
            const managerName = options.manager?.username || options.managerName || leave.approvalManager || leave.reportingManager || 'Manager';
            const remarks = options.remarks || leave.changeRemarks || '';
            const { subject, html } = buildEmployeeApprovalConfirmationEmail(leave, { managerName, remarks });
            const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
            const managerName = options.manager?.username || options.managerName || leave.approvalManager || leave.reportingManager || 'Manager';
            const remarks = options.remarks || leave.changeRemarks || '';
            const { subject, html } = buildEmployeeApprovalConfirmationEmail(leave, { managerName, remarks });
            const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;
            const managerName = options.manager?.username || options.managerName || leave.approvalManager || leave.reportingManager || 'Manager';
            const remarks = options.remarks || leave.changeRemarks || '';
            const { subject, html } = buildEmployeeApprovalConfirmationEmail(leave, { managerName, remarks });
            const sender = options.from || `"Sonashi HRMS" <${process.env.EMAIL_USER}>`;

            try {
                await transporter.sendMail({
                    from: sender,
                    to: employeeEmail,
                    subject,
                    html,
                });
                const mailRes = await sendMailChecked(transporter, {
                    from: sender,
                    to: employeeEmail,
                    subject,
                    html,
                });
                const mailRes = await sendMailChecked(transporter, {
                    from: sender,
                    to: employeeEmail,
                    subject,
                    html,
                });
                const mailRes = await sendMailChecked(transporter, {
                    from: sender,
                    to: employeeEmail,
                    subject,
                    html,
                });
                const mailRes = await sendMailChecked(transporter, {
                    from: sender,
                    to: employeeEmail,
                    subject,
                    html,
                });

                if (mailRes.ok) {
                    console.log(`[Leave] Approval confirmation sent to employee ${employeeEmail} for leave ${leaveId}`);
                    if (mailRes.ok) {
                        console.log(`[Leave] Approval confirmation sent to employee ${employeeEmail} for leave ${leaveId}`);
                        if (mailRes.ok) {
                            console.log(`[Leave] Approval confirmation sent to employee ${employeeEmail} for leave ${leaveId}`);
                            if (mailRes.ok) {
                                console.log(`[Leave] Approval confirmation sent to employee ${employeeEmail} for leave ${leaveId}`);

                                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                    try {
                                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                            $set: {
                                                employeeApprovalEmailSent: true,
                                                employeeApprovalEmailSentAt: new Date(),
                                                'adminLeaveNotifications.lastError': '',
                                            }
                                        });
                                    } catch (_) { }
                                }
                                leave.employeeApprovalEmailSent = true;
                                return { sent: [employeeEmail], recipient: employeeEmail };
                            } catch (err) {
                                console.error(`[Leave] Approval confirmation email failed to ${employeeEmail}:`, err?.message || err);
                                return { failed: [employeeEmail], error: err?.message || String(err) };
                            }
                            if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                                try {
                                    await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                        $set: {
                                            employeeApprovalEmailSent: true,
                                            employeeApprovalEmailSentAt: new Date(),
                                            'adminLeaveNotifications.lastError': '',
                                        }
                                    });
                                } catch (_) { }
                            }
                            leave.employeeApprovalEmailSent = true;
                            return { sent: [employeeEmail], recipient: employeeEmail };
                        }
                        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                            try {
                                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                    $set: {
                                        employeeApprovalEmailSent: true,
                                        employeeApprovalEmailSentAt: new Date(),
                                        'adminLeaveNotifications.lastError': '',
                                    }
                                });
                            } catch (_) { }
                        }
                        leave.employeeApprovalEmailSent = true;
                        return { sent: [employeeEmail], recipient: employeeEmail };
                    }
                    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                        try {
                            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                                $set: {
                                    employeeApprovalEmailSent: true,
                                    employeeApprovalEmailSentAt: new Date(),
                                    'adminLeaveNotifications.lastError': '',
                                }
                            });
                        } catch (_) { }
                    }
                    leave.employeeApprovalEmailSent = true;
                    return { sent: [employeeEmail], recipient: employeeEmail };
                }

                const errMsg = mailRes.error || 'SMTP send failure';
                console.error(`[Leave] Approval confirmation email failed to ${employeeEmail}:`, errMsg);
                if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                    try {
                        await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                            $set: { 'adminLeaveNotifications.lastError': errMsg }
                        });
                    } catch (_) { }
                }
                return { failed: [employeeEmail], error: errMsg };
            }
    const errMsg = mailRes.error || 'SMTP send failure';
            console.error(`[Leave] Approval confirmation email failed to ${employeeEmail}:`, errMsg);
            if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
                try {
                    await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                        $set: { 'adminLeaveNotifications.lastError': errMsg }
                    });
                } catch (_) { }
            }
            return { failed: [employeeEmail], error: errMsg };
        }
        console.error(`[Leave] Approval confirmation email failed to ${employeeEmail}:`, errMsg);
        if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
            try {
                await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                    $set: { 'adminLeaveNotifications.lastError': errMsg }
                });
            } catch (_) { }
        }
        return { failed: [employeeEmail], error: errMsg };
    }
    console.error(`[Leave] Approval confirmation email failed to ${employeeEmail}:`, errMsg);
    if (leaveId && LeaveRequestModel?.findByIdAndUpdate) {
        try {
            await LeaveRequestModel.findByIdAndUpdate(leaveId, {
                $set: { 'adminLeaveNotifications.lastError': errMsg }
            });
        } catch (_) { }
    }
    return { failed: [employeeEmail], error: errMsg };
}

module.exports = {
    getLeaveTransporter,
    leaveManagementUrl,
    resolveManagerRecipient,
    resolveManagerRecipientWithMeta,
    resolveApprovalManagerRecipients,
    resolveAdminRequesterRecipient,
    buildAdminLeaveSubmissionEmail,
    buildAdminLeaveApprovedEmail,
    buildAdminLeaveRejectedEmail,
    buildLeaveApprovalRequestEmail,
    buildLeaveReminderEmail,
    buildEmployeeApprovalConfirmationEmail,
    sendAdminLeaveSubmittedEmail,
    sendAdminLeaveApprovedEmail,
    sendAdminLeaveRejectedEmail,
    sendApprovalManagerRequestEmail,
    sendPendingLeaveReminderEmail,
    checkAndSendPendingLeaveReminders,
    sendLeaveApprovalConfirmationToEmployee,
};
module.exports = {
    getLeaveTransporter,
    leaveManagementUrl,
    resolveManagerRecipient,
    resolveManagerRecipientWithMeta,
    resolveApprovalManagerRecipients,
    resolveAdminRequesterRecipient,
    buildAdminLeaveSubmissionEmail,
    buildAdminLeaveApprovedEmail,
    buildAdminLeaveRejectedEmail,
    buildLeaveApprovalRequestEmail,
    buildLeaveReminderEmail,
    buildEmployeeApprovalConfirmationEmail,
    sendAdminLeaveSubmittedEmail,
    sendAdminLeaveApprovedEmail,
    sendAdminLeaveRejectedEmail,
    sendApprovalManagerRequestEmail,
    sendPendingLeaveReminderEmail,
    checkAndSendPendingLeaveReminders,
    sendLeaveApprovalConfirmationToEmployee,
module.exports = {
    getLeaveTransporter,
    leaveManagementUrl,
    resolveManagerRecipient,
    resolveManagerRecipientWithMeta,
    resolveApprovalManagerRecipients,
    resolveAdminRequesterRecipient,
    buildAdminLeaveSubmissionEmail,
    buildAdminLeaveApprovedEmail,
    buildAdminLeaveRejectedEmail,
    buildLeaveApprovalRequestEmail,
    buildLeaveReminderEmail,
    buildEmployeeApprovalConfirmationEmail,
    sendAdminLeaveSubmittedEmail,
    sendAdminLeaveApprovedEmail,
    sendAdminLeaveRejectedEmail,
    sendApprovalManagerRequestEmail,
    sendPendingLeaveReminderEmail,
    checkAndSendPendingLeaveReminders,
    sendLeaveApprovalConfirmationToEmployee,
};
