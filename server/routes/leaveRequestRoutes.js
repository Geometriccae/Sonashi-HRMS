const express = require('express');
const router = express.Router();
const nodemailer = require('nodemailer');
const LeaveRequest = require('../models/LeaveRequest');
const User = require('../models/User');
const Employee = require('../models/Employee');
const authMiddleware = require('../middleware/authMiddleware');
const { calculateWorkingDays, isPublicHoliday } = require('../utils/leaveUtils');
const { notifyLeaveSubmitted, notifyLeaveStatusChange } = require('../services/hrNotificationService');
const {
    sendPendingLeaveNotification,
    getPendingLeaveRecipients,
} = require('../services/pendingLeaveEmailService');
const {
    sendAdminLeaveSubmittedEmail,
    sendAdminLeaveApprovedEmail,
    sendAdminLeaveRejectedEmail,
    sendApprovalManagerRequestEmail,
    sendLeaveApprovalConfirmationToEmployee,
} = require('../services/adminLeaveEmailService');
const {
    initAndSendLeaveApprovalWorkflow,
    handleManagerDecision,
    sendAdminHrNotification,
    sendThreeDayPendingReminders,
    renderDecisionHtmlPage,
} = require('../services/leaveApprovalWorkflowService');
const {
    patchListCacheEmployee,
    invalidateListCache,
    invalidateApprovedLeavesCache,
} = require('../utils/employeeListCache');
const {
    resolveEmployeeVacationStatus,
    leaveBelongsToEmployee,
    toCalendarDate,
    APPROVED_LEAVE_STATUSES,
} = require('../utils/vacationStatusFromDates');
const {
    resolveLeaveOwnerIds,
    buildEmployeeLeaveMongoFilter,
    enrichLeaveRowsWithEmployeeIdentity,
    identityFieldsFromEmployee,
} = require('../utils/leaveEmployeeIdentity');

const CHANGE_STATUSES = ['Created', 'Modified', 'Cancelled', 'Approved', 'Rejected', 'Error'];

const LEAVE_LIST_TTL_MS = 30000;
const LEAVE_METRICS_TTL_MS = 60000;
let _leaveListCache = { key: '', data: null, ts: 0 };
let _leaveMetricsCache = { key: '', data: null, ts: 0 };

function leaveListCacheKey(role, status, employeeId) {
    return `${role || ''}|${status || ''}|${employeeId || ''}`;
}

/** Merge an extra Mongo clause into a filter without clobbering existing $or/$and. */
function andMongoClause(filter, clause) {
    if (!clause) {
        if (!filter) return {};
        if (filter.$and) return { ...filter, $and: [...filter.$and] };
        return { ...filter };
    }
    if (!filter || Object.keys(filter).length === 0) {
        return { ...clause };
    }
    if (filter.$and) {
        return { ...filter, $and: [...filter.$and, clause] };
    }
    return { $and: [{ ...filter }, clause] };
}

function getLeaveListCache(key) {
    if (_leaveListCache.data && _leaveListCache.key === key && Date.now() - _leaveListCache.ts < LEAVE_LIST_TTL_MS) {
        return _leaveListCache.data;
    }
    return null;
}

function setLeaveListCache(key, data) {
    _leaveListCache = { key, data, ts: Date.now() };
}

function getLeaveMetricsCache(key) {
    if (_leaveMetricsCache.data && _leaveMetricsCache.key === key && Date.now() - _leaveMetricsCache.ts < LEAVE_METRICS_TTL_MS) {
        return _leaveMetricsCache.data;
    }
    return null;
}

function setLeaveMetricsCache(key, data) {
    _leaveMetricsCache = { key, data, ts: Date.now() };
}

function invalidateLeaveListCache() {
    _leaveListCache = { key: '', data: null, ts: 0 };
    _leaveMetricsCache = { key: '', data: null, ts: 0 };
    invalidateApprovedLeavesCache();
}

function actorName(user) {
    return user?.username || user?.emailId || user?.name || 'System';
}

function buildChangeEntry(changeStatus, user, remarks = '') {
    const now = new Date();
    return {
        changeStatus,
        changedBy: actorName(user),
        changedByUser: user?._id || user?.id || null,
        changedOn: now,
        remarks: remarks || ''
    };
}

function applyChangeAudit(updateData, changeStatus, user, remarks = '') {
    const entry = buildChangeEntry(changeStatus, user, remarks);
    updateData.changeStatus = entry.changeStatus;
    updateData.changedBy = entry.changedBy;
    updateData.changedByUser = entry.changedByUser;
    updateData.changedOn = entry.changedOn;
    updateData.changeRemarks = entry.remarks;
    return entry;
}

const isObjectIdStr = (v) => typeof v === "string" && /^[a-fA-F0-9]{24}$/.test(v);

function excelLeaveDays(start, end) {
    if (!start || !end) return null;
    const s = new Date(start);
    const e = new Date(end);
    if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return null;
    const days = Math.round(
        (Date.UTC(e.getFullYear(), e.getMonth(), e.getDate()) -
            Date.UTC(s.getFullYear(), s.getMonth(), s.getDate())) / 86400000
    );
    if (!Number.isFinite(days) || days < 0) return null;
    return days === 0 ? 1 : days;
}

function leaveTakenDaysForYearMap(leave) {
    const stored = leave?.leaveDays != null && leave.leaveDays !== '' ? Number(leave.leaveDays) : NaN;
    if (Number.isFinite(stored) && stored >= 0) return stored;
    return excelLeaveDays(leave?.startDate, leave?.endDate) || 0;
}

function leaveCountedInExcelYearMap(leave, emp) {
    if (String(leave?.importSource || '') !== 'excel-master-tracker') return false;
    const map = emp?.excelLeaveYearTaken;
    if (!map || typeof map !== 'object') return false;
    const importedAt = emp.excelLeaveImportedAt ? new Date(emp.excelLeaveImportedAt).getTime() : null;
    if (!importedAt || Number.isNaN(importedAt)) return true;
    const created = leave.createdAt ? new Date(leave.createdAt).getTime() : 0;
    if (!created) return true;
    return created <= importedAt + 86400000;
}

/**
 * excelLeaveYearTaken is a snapshot of imported yearly totals. Deleting the
 * LeaveRequest row does not remove those days unless the map is reduced too.
 */
async function subtractDeletedImportedLeaveFromYearMap(leaveRequest) {
    try {
        if (!leaveRequest) return;
        const emp = await resolveEmployeeForLeave(leaveRequest);
        if (!emp || !leaveCountedInExcelYearMap(leaveRequest, emp)) return;

        const start = toCalendarDate(leaveRequest.startDate);
        if (!start) return;
        const year = start.getFullYear();
        const days = leaveTakenDaysForYearMap(leaveRequest);
        if (!days) return;

        const map = { ...(typeof emp.excelLeaveYearTaken === 'object' ? emp.excelLeaveYearTaken : {}) };
        const key = Object.prototype.hasOwnProperty.call(map, year)
            ? year
            : Object.prototype.hasOwnProperty.call(map, String(year))
                ? String(year)
                : year;
        const current = Number(map[key] ?? 0);
        if (!Number.isFinite(current) || current <= 0) return;

        const next = Math.max(0, Math.round((current - days) * 100) / 100);
        map[key] = next;
        await Employee.findByIdAndUpdate(emp._id, { $set: { excelLeaveYearTaken: map } });
        patchListCacheEmployee(emp._id, { excelLeaveYearTaken: map });
    } catch (err) {
        console.error('[Leave] Year-map subtract error:', err.message || err);
    }
}

/**
 * Map form employeeId (Employee._id or User._id) to the leave.employee owner ref.
 * Prefer linked User; if the Employee has no login User, store Employee._id
 * (resolveEmployeeForLeave already supports that). Never silently keep the
 * acting admin as the leave employee when a valid Employee was selected.
 */
async function resolveLeaveEmployeeTarget(employeeId, employeeName, fallbackUserId) {
    const result = {
        targetId: fallbackUserId,
        employeeName: employeeName || null,
        linkedVia: 'fallback',
    };
    if (!employeeId || !isObjectIdStr(String(employeeId))) {
        return result;
    }

    const id = String(employeeId);
    const empDoc = await Employee.findById(id).lean();
    if (empDoc) {
        result.employeeName = empDoc.employeeName || employeeName || null;
        const equivalentUser = await User.findOne({ employeeId: empDoc._id }).select('_id').lean();
        if (equivalentUser) {
            result.targetId = equivalentUser._id;
            result.linkedVia = 'user-by-employee';
            return result;
        }
        // No User account for this employee — persist Employee._id as leave.employee
        result.targetId = empDoc._id;
        result.linkedVia = 'employee-only';
        return result;
    }

    const asUser = await User.findById(id).select('_id username').lean();
    if (asUser) {
        result.targetId = asUser._id;
        result.linkedVia = 'user-id';
        if (!result.employeeName) result.employeeName = asUser.username || null;
        return result;
    }

    return result;
}

/** Resolve Employee document linked to a leave request (User → Employee). */
async function resolveEmployeeForLeave(leaveRequest) {
    if (!leaveRequest) return null;

    if (leaveRequest.employeeRecordId) {
        const byRecord = await Employee.findById(leaveRequest.employeeRecordId);
        if (byRecord) return byRecord;
    }

    const empRef = leaveRequest.employee?._id || leaveRequest.employee;
    if (empRef) {
        const user = await User.findById(empRef).populate('employeeId');
        if (user?.employeeId) {
            const linkedId = user.employeeId._id || user.employeeId;
            const emp = await Employee.findById(linkedId);
            if (emp) return emp;
        }

        // leave.employee may be the Employee._id when no User account exists
        const asEmployee = await Employee.findById(empRef);
        if (asEmployee) return asEmployee;

        if (user) {
            const byUser = await Employee.findOne({
                $or: [
                    { emailId: user.emailId },
                    { employeeName: user.username },
                ],
            });
            if (byUser) return byUser;
        }
    }

    if (leaveRequest.employeeId) {
        const byCode = await Employee.findOne({ employeeId: leaveRequest.employeeId });
        if (byCode) return byCode;
        const byMongo = await Employee.findById(leaveRequest.employeeId);
        if (byMongo) return byMongo;
    }

    return null;
}

/**
 * Recalculate vacation status from approved leave dates and persist it
 * so stored employee.vacationStatus matches every other route.
 */
async function syncEmployeeVacationStatus(leaveRequest) {
    try {
        if (!leaveRequest) return;
        const emp = await resolveEmployeeForLeave(leaveRequest);
        if (!emp) return;

        const leaves = await LeaveRequest.find({
            status: { $in: APPROVED_LEAVE_STATUSES },
        })
            .select('employee employeeRecordId employeeId employeeName leaveType startDate endDate status travellingDate returnDate firstWorkingDay adminApprovedAt hodApprovedAt createdAt updatedAt')
            .lean();

        const empPlain = typeof emp.toObject === 'function' ? emp.toObject() : emp;

        const approvedForEmployee = leaves
            .filter((row) => leaveBelongsToEmployee(row, empPlain))
            .filter((row) => row.startDate && row.endDate)
            .sort((a, b) => new Date(b.startDate) - new Date(a.startDate));
        const today = toCalendarDate(new Date());
        const active = approvedForEmployee.find((row) => {
            const start = toCalendarDate(row.travellingDate || row.startDate);
            const end = toCalendarDate(row.endDate);
            return start && end && start <= today && today <= end;
        });
        const future = [...approvedForEmployee]
            .filter((row) => {
                const start = toCalendarDate(row.travellingDate || row.startDate);
                return start && start > today;
            })
            .sort((a, b) => toCalendarDate(a.travellingDate || a.startDate) - toCalendarDate(b.travellingDate || b.startDate))[0];
        const controllingLeave = active || future || approvedForEmployee[0] || null;

        // Resolve as leave-sourced with the controlling trip dates so a previous
        // manual status cannot keep Applied-On-era or stale labels.
        const patched = {
            ...empPlain,
            vacationStatusSource: 'leave',
        };
        if (controllingLeave) {
            patched.travellingDate = controllingLeave.travellingDate || controllingLeave.startDate;
            patched.leaveEndDate = controllingLeave.endDate;
            const start = toCalendarDate(patched.travellingDate);
            const end = toCalendarDate(controllingLeave.endDate);
            const isCurrentOrFuture = Boolean(
                start && ((end && start <= today && today <= end) || start > today)
            );
            if (isCurrentOrFuture) {
                patched.returnDate = null;
                patched.firstWorkingDay = null;
            }
        } else {
            // Last approved leave was removed — leftover trip dates would keep
            // Annual Vacation / status showing a deleted leave.
            patched.travellingDate = null;
            patched.leaveEndDate = null;
            patched.returnDate = null;
            patched.firstWorkingDay = null;
        }
        const vacationStatus = resolveEmployeeVacationStatus(patched, leaves) || 'Onsite';

        const patch = {
            vacationStatus,
            vacationStatusSource: 'leave',
            vacationStatusUpdatedAt: new Date(),
        };
        if (controllingLeave) {
            patch.travellingDate = controllingLeave.travellingDate || controllingLeave.startDate;
            patch.leaveEndDate = controllingLeave.endDate;
            if (vacationStatus === 'Vacation Pending') {
                if (controllingLeave.lastWorkingDay) {
                    patch.lastWorkingDay = controllingLeave.lastWorkingDay;
                }
                patch.returnDate = null;
                patch.firstWorkingDay = null;
            } else if (vacationStatus === 'On Vacation') {
                patch.returnDate = null;
                patch.firstWorkingDay = null;
            }
        } else {
            patch.travellingDate = null;
            patch.leaveEndDate = null;
            patch.returnDate = null;
            patch.firstWorkingDay = null;
        }
        await Employee.findByIdAndUpdate(emp._id, { $set: patch });
        patchListCacheEmployee(emp._id, patch);
        // When leave dates put the employee back On Vacation / Yet to Go, clear a
        // leftover early-return stamp on the LeaveRequest too (Annual Vacations
        // mark-return may have set it).
        if (
            controllingLeave &&
            (vacationStatus === 'Vacation Pending' || vacationStatus === 'On Vacation') &&
            (controllingLeave.returnDate || controllingLeave.firstWorkingDay)
        ) {
            await LeaveRequest.findByIdAndUpdate(controllingLeave._id, {
                $set: { returnDate: null, firstWorkingDay: null },
            });
            invalidateApprovedLeavesCache();
        }
        // Approval/re-approval must not leave another route serving the old
        // employee category from the shared list cache.
        invalidateListCache();
    } catch (err) {
        console.error('[Leave] Vacation status sync error:', err.message || err);
    }
}

function getLeaveTransporter() {
    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
        console.warn('[Leave] EMAIL_USER or EMAIL_PASS not set in .env – cannot send leave emails');
        return null;
    }
    return nodemailer.createTransport({
        host: 'smtp.gmail.com',
        port: 587,
        secure: false,
        auth: {
            user: process.env.EMAIL_USER,
            pass: process.env.EMAIL_PASS,
        },
        tls: { rejectUnauthorized: false },
    });
}

/** Flow: Employee submits leave → email to HOD and HR Admin (both receive). All emails FROM EMAIL_USER. */
async function sendLeaveRequestToHodAndAdmin(leaveRequest) {
    const transporter = getLeaveTransporter();
    if (!transporter) return;
    try {
        const [hodUsers, adminUsers] = await Promise.all([
            User.find({ role: 'hod' }, 'emailId username').lean(),
            User.find({ role: 'admin' }, 'emailId username').lean(),
        ]);
        const toHod = hodUsers.map(u => (u.emailId && String(u.emailId).trim()) || null).filter(Boolean);
        const toAdmin = adminUsers.map(u => (u.emailId && String(u.emailId).trim()) || null).filter(Boolean);
        if (toHod.length === 0 && toAdmin.length === 0) {
            console.warn('[Leave] No HOD or Admin with emailId. Set emailId for users with role "hod" and "admin".');
            return;
        }
        if (toAdmin.length === 0) {
            console.warn('[Leave] No Admin user with emailId. Add emailId for the user with role "admin" in User collection.');
        }
        // Pending-leave approvers already receive their own approval email for this request.
        const pendingApprovers = leaveRequest.status === 'Pending'
            ? new Set(getPendingLeaveRecipients())
            : new Set();
        const toList = [...new Set([...toHod, ...toAdmin])]
            .filter((to) => !pendingApprovers.has(String(to).toLowerCase()));
        if (toList.length === 0) return;
        console.log('[Leave] Sending new leave request – HOD:', toHod.length, 'recipient(s), Admin:', toAdmin.length, 'recipient(s). To:', toList.join(', '));
        const startStr = leaveRequest.startDate ? new Date(leaveRequest.startDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '';
        const endStr = leaveRequest.endDate ? new Date(leaveRequest.endDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '';
        const subject = `Leave Request from ${leaveRequest.employeeName || 'Employee'}`;
        const html = `
            <div style="font-family: Arial, sans-serif; padding: 20px; max-width: 600px;">
                <h2 style="color: #1a73e8;">New Leave Request</h2>
                <p><strong>Employee:</strong> ${leaveRequest.employeeName || 'N/A'}</p>
                <p><strong>Company:</strong> ${leaveRequest.company || 'N/A'}</p>
                <p><strong>Leave Type:</strong> ${leaveRequest.leaveType || 'N/A'}</p>
                <p><strong>Start Date:</strong> ${startStr}</p>
                <p><strong>End Date:</strong> ${endStr}</p>
                <p><strong>Reason:</strong> ${leaveRequest.reason || 'N/A'}</p>
                <p><strong>Applied On:</strong> ${leaveRequest.appliedOn ? new Date(leaveRequest.appliedOn).toLocaleString('en-IN') : 'N/A'}</p>
                <p style="margin-top: 20px; color: #555;">Please review and approve or reject in the leave request portal.</p>
            </div>
        `;
        for (const to of toList) {
            try {
                await transporter.sendMail({
                    from: `"Auxin Leave" <${process.env.EMAIL_USER}>`,
                    to,
                    subject,
                    html,
                });
                console.log('[Leave] Sent new leave request to HOD/Admin:', to);
            } catch (e) {
                console.error('[Leave] Failed to send to HOD/Admin', to, e.message);
            }
        }
    } catch (err) {
        console.error('[Leave] Failed to email HOD/Admin:', err);
    }
}

/** Flow: When HOD or Admin approve/reject → email to employee. All emails FROM EMAIL_USER. */
async function sendLeaveStatusToEmployee(leaveRequest, newStatus) {
    const transporter = getLeaveTransporter();
    if (!transporter) return;
    try {
        let employeeEmail = null;
        const emp = leaveRequest.employee;
        if (emp && typeof emp === 'object' && emp.emailId) {
            employeeEmail = String(emp.emailId).trim() || null;
        }
        if (!employeeEmail && leaveRequest.employee) {
            const user = await User.findById(leaveRequest.employee).select('emailId').lean();
            employeeEmail = (user && user.emailId && String(user.emailId).trim()) || null;
        }
        if (!employeeEmail) {
            console.warn('[Leave] No employee email for leave request', leaveRequest._id);
            return;
        }
        const startStr = leaveRequest.startDate ? new Date(leaveRequest.startDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '';
        const endStr = leaveRequest.endDate ? new Date(leaveRequest.endDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '';
        let statusLabel;
        let messageLine;
        if (newStatus === 'HOD Approved') {
            statusLabel = 'Approved by HOD';
            messageLine = 'Your leave request has been <strong>approved by HOD</strong> and is pending admin approval.';
        } else if (newStatus === 'Approved') {
            statusLabel = 'Approved';
            messageLine = 'Your leave request has been <strong>approved</strong>.';
        } else if (newStatus === 'Rejected') {
            statusLabel = 'Rejected';
            messageLine = 'Your leave request has been <strong>rejected</strong>.';
        } else {
            statusLabel = newStatus;
            messageLine = `Your leave request status: <strong>${newStatus}</strong>.`;
        }
        const html = `
            <div style="font-family: Arial, sans-serif; padding: 20px; max-width: 600px;">
                <h2 style="color: #1a73e8;">Leave Request – ${statusLabel}</h2>
                <p>${messageLine}</p>
                <p><strong>Leave Type:</strong> ${leaveRequest.leaveType || 'N/A'}</p>
                <p><strong>Period:</strong> ${startStr} to ${endStr}</p>
                <p><strong>Reason:</strong> ${leaveRequest.reason || 'N/A'}</p>
                <p style="margin-top: 20px; color: #555;">Thank you.</p>
            </div>
        `;
        await transporter.sendMail({
            from: `"Auxin Leave" <${process.env.EMAIL_USER}>`,
            to: employeeEmail,
            subject: `Leave Request – ${statusLabel}`,
            html,
        });
        console.log('[Leave] Sent status to employee:', employeeEmail);
    } catch (err) {
        console.error('[Leave] Failed to email employee:', err.message || err);
    }
}

/** Check if any day in [startDate, endDate] (inclusive) is a government holiday. */
function hasHolidayInRange(startDate, endDate) {
    const start = parseLocalDate(startDate);
    const end = parseLocalDate(endDate);
    if (!start || !end || start > end) return false;
    const current = new Date(start);
    while (current <= end) {
        if (isPublicHoliday(current)) return true;
        current.setDate(current.getDate() + 1);
    }
    return false;
}

function parseLocalDate(dateStr) {
    if (!dateStr) return null;
    const s = String(dateStr).trim();
    const match = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (match) {
        const y = parseInt(match[1], 10), m = parseInt(match[2], 10) - 1, d = parseInt(match[3], 10);
        const date = new Date(y, m, d);
        return isNaN(date.getTime()) ? null : date;
    }
    const d = new Date(dateStr);
    return isNaN(d.getTime()) ? null : new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

// Get all leave requests
router.get('/', authMiddleware, async (req, res) => {
    try {
        const { status } = req.query;
        // Accept Employee._id, User._id, or HR code — never match by name alone for ownership
        const employeeKey = String(
            req.query.employeeRecordId || req.query.employeeId || ''
        ).trim();
        const view = String(req.query.view || '').toLowerCase();
        const isLite = view === 'lite' || view === 'vacation';
        const page = parseInt(req.query.page, 10);
        const limit = parseInt(req.query.limit, 10);
        const paginate = !isLite && !isNaN(page) && page > 0 && !isNaN(limit) && limit > 0;
        const search = String(req.query.search || '').trim();
        const department = String(req.query.department || '').trim();
        const reportingManager = String(req.query.reportingManager || req.query.manager || '').trim();
        const year = String(req.query.year || '').trim();
        const month = String(req.query.month || '').trim();
        const startDate = String(req.query.startDate || '').trim();
        const endDate = String(req.query.endDate || '').trim();
        const leaveType = String(req.query.leaveType || '').trim();
        let filter = {};

        if (req.user.role === 'hod') {
            if (status && status !== 'All') {
                if (status === 'History') {
                    filter.status = { $in: ['Approved', 'Rejected', 'Cancelled'] };
                } else {
                    filter.status = status;
                }
            } else {
                filter.status = { $in: ['Pending', 'HOD Approved', 'Approved', 'Rejected', 'Cancelled'] };
            }
        } else if (
            req.user.role === 'admin' ||
            req.user.role === 'hr' ||
            req.user.role === 'viewer' ||
            req.user.role === 'authorize_user'
        ) {
            const visibleStatuses = ['Pending', 'HOD Approved', 'Approved', 'Rejected', 'Cancelled'];

            if (status && status !== 'All') {
                if (status === 'History') {
                    filter.status = { $in: ['Approved', 'Rejected', 'Cancelled'] };
                } else if (visibleStatuses.includes(status)) {
                    filter.status = status;
                } else {
                    filter.status = 'RESTRICTED_VIEW';
                }
            } else {
                filter.status = { $in: visibleStatuses };
            }
        } else {
            filter.employee = req.user.id;
            if (status && status !== 'All') {
                if (status === 'History') {
                    filter.status = { $in: ['Approved', 'Rejected', 'Cancelled'] };
                } else {
                    filter.status = status;
                }
            }
        }

        let resolvedOwner = null;
        if (
            employeeKey &&
            (req.user.role === 'hod' ||
                req.user.role === 'admin' ||
                req.user.role === 'hr' ||
                req.user.role === 'viewer' ||
                req.user.role === 'authorize_user')
        ) {
            resolvedOwner = await resolveLeaveOwnerIds(employeeKey, { User, Employee });
            const ownerFilter = buildEmployeeLeaveMongoFilter(resolvedOwner);
            if (ownerFilter) {
                filter = andMongoClause(filter, ownerFilter);
            } else {
                filter = andMongoClause(filter, { _id: null });
            }
        }

        if (isLite) {
            filter.status = { $in: ['Approved', 'HOD Approved'] };
        }

        if (search) {
            const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            const searchOr = [
                { employeeName: regex },
                { employeeId: regex },
            ];
            const searchOwner = await resolveLeaveOwnerIds(search, { User, Employee });
            const searchOwnerFilter = buildEmployeeLeaveMongoFilter(searchOwner);
            if (searchOwnerFilter) {
                searchOr.push(searchOwnerFilter);
            }
            filter = andMongoClause(filter, { $or: searchOr });
        }
        if (department && department !== 'All') {
            filter.department = department;
        }
        if (reportingManager && reportingManager !== 'All') {
            filter.reportingManager = reportingManager;
        }
        if (leaveType && leaveType !== 'All') {
            if (leaveType === 'Annual Leave') {
                filter.leaveType = { $in: ['Annual Leave', 'Vacation'] };
            } else {
                filter.leaveType = leaveType;
            }
        }
        // Date filters — match Leave Management UI (UTC year/month on startDate)
        if (year && year !== 'All') {
            const y = parseInt(year, 10);
            if (!Number.isNaN(y)) {
                if (month && month !== 'All') {
                    const m = parseInt(month, 10);
                    if (!Number.isNaN(m) && m >= 0 && m <= 11) {
                        filter.startDate = {
                            $gte: new Date(Date.UTC(y, m, 1)),
                            $lte: new Date(Date.UTC(y, m + 1, 0, 23, 59, 59, 999)),
                        };
                    }
                } else {
                    filter.startDate = {
                        $gte: new Date(Date.UTC(y, 0, 1)),
                        $lte: new Date(Date.UTC(y, 11, 31, 23, 59, 59, 999)),
                    };
                }
            }
        } else if (month && month !== 'All') {
            const m = parseInt(month, 10);
            if (!Number.isNaN(m) && m >= 0 && m <= 11) {
                filter.$expr = { $eq: [{ $month: '$startDate' }, m + 1] };
            }
        }
        if (startDate) {
            const d = new Date(startDate);
            if (!Number.isNaN(d.getTime())) {
                filter.startDate = { ...(filter.startDate || {}), $gte: d };
            }
        }
        if (endDate) {
            const d = new Date(endDate);
            if (!Number.isNaN(d.getTime())) {
                d.setHours(23, 59, 59, 999);
                filter.endDate = { $lte: d };
            }
        }

        const cacheKey = leaveListCacheKey(req.user?.role, status, employeeKey || '')
            + (isLite ? '|lite' : '')
            + (paginate
                ? `|p${page}|l${limit}|s${search}|d${department}|m${reportingManager}|y${year}|mo${month}|sd${startDate}|ed${endDate}|lt${leaveType}`
                : '|all|v3leaveDays');
        const skipCache =
            String(req.query.fresh || '') === '1' ||
            String(req.query.fresh || '').toLowerCase() === 'true';
        const cachedLeaves = skipCache ? null : getLeaveListCache(cacheKey);
        if (cachedLeaves) {
            return res.json(cachedLeaves);
        }

        const LEAVE_TABLE_SELECT =
            'employee employeeRecordId employeeId employeeName company department reportingManager leaveType startDate endDate leaveDays importSource reason status appliedOn requestAirfare airfareStatus isPastLeave changeStatus changedBy changedOn requesterRole hodApprovedBy adminApprovedBy';

        let leaveRequests;
        if (isLite) {
            leaveRequests = await LeaveRequest.find(filter)
                .select('employee employeeRecordId employeeId employeeName leaveType startDate endDate leaveDays importSource status travellingDate lastWorkingDay returnDate firstWorkingDay department appliedOn requestAirfare')
                .sort({ appliedOn: -1 })
                .lean();
            leaveRequests = await enrichLeaveRowsWithEmployeeIdentity(leaveRequests, { User, Employee });
            setLeaveListCache(cacheKey, leaveRequests);
            return res.json(leaveRequests);
        }

        if (paginate) {
            const safeLimit = Math.min(100, Math.max(1, limit));
            const skip = (page - 1) * safeLimit;

            let baseStatusFilter = {};
            if (req.user.role === 'hod' || req.user.role === 'admin' || req.user.role === 'hr' || req.user.role === 'viewer' || req.user.role === 'authorize_user') {
                baseStatusFilter.status = { $in: ['Pending', 'HOD Approved', 'Approved', 'Rejected', 'Cancelled'] };
            } else {
                baseStatusFilter.employee = req.user.id;
            }
            if (employeeKey && (req.user.role === 'hod' || req.user.role === 'admin' || req.user.role === 'hr' || req.user.role === 'viewer' || req.user.role === 'authorize_user')) {
                const ownerFilter = buildEmployeeLeaveMongoFilter(resolvedOwner || await resolveLeaveOwnerIds(employeeKey, { User, Employee }));
                if (ownerFilter) {
                    baseStatusFilter = andMongoClause(baseStatusFilter, ownerFilter);
                } else {
                    baseStatusFilter = andMongoClause(baseStatusFilter, { _id: null });
                }
            }

            const metricsKey = `metrics|${req.user?.role || ''}|${employeeKey || ''}|v2`;
            let metricsBundle = getLeaveMetricsCache(metricsKey);
            if (!metricsBundle) {
                const [pending, approved, rejected, allVisible, departments, managers] = await Promise.all([
                    LeaveRequest.countDocuments(andMongoClause({ ...baseStatusFilter }, { status: 'Pending' })),
                    LeaveRequest.countDocuments(andMongoClause({ ...baseStatusFilter }, { status: 'Approved' })),
                    LeaveRequest.countDocuments(andMongoClause({ ...baseStatusFilter }, { status: 'Rejected' })),
                    LeaveRequest.countDocuments(baseStatusFilter),
                    LeaveRequest.distinct('department', baseStatusFilter),
                    LeaveRequest.distinct('reportingManager', baseStatusFilter),
                ]);
                metricsBundle = {
                    metrics: { total: allVisible, pending, approved, rejected },
                    filterOptions: {
                        departments: (departments || []).filter(Boolean).sort(),
                        managers: (managers || []).filter(Boolean).sort(),
                    },
                };
                setLeaveMetricsCache(metricsKey, metricsBundle);
            }

            const [rowsRaw, total] = await Promise.all([
                LeaveRequest.find(filter)
                    .select(LEAVE_TABLE_SELECT)
                    .populate('employee', 'username emailId employeeId role')
                    .sort({ appliedOn: -1 })
                    .skip(skip)
                    .limit(safeLimit)
                    .lean(),
                LeaveRequest.countDocuments(filter),
            ]);
            const rows = await enrichLeaveRowsWithEmployeeIdentity(rowsRaw, { User, Employee });

            const payload = {
                data: rows,
                total,
                page,
                limit: safeLimit,
                totalPages: Math.max(1, Math.ceil(total / safeLimit)),
                metrics: metricsBundle.metrics,
                filterOptions: metricsBundle.filterOptions,
            };
            setLeaveListCache(cacheKey, payload);
            return res.json(payload);
        }

        leaveRequests = await LeaveRequest.find(filter)
            .populate('employee', 'username emailId employeeId role')
            .populate('hodApprovedBy', 'username')
            .populate('adminApprovedBy', 'username')
            .populate('changedByUser', 'username')
            .sort({ appliedOn: -1 })
            .lean();

        leaveRequests = await enrichLeaveRowsWithEmployeeIdentity(leaveRequests, { User, Employee });

        setLeaveListCache(cacheKey, leaveRequests);

        res.json(leaveRequests);
    } catch (error) {
        console.error('Error fetching leave requests:', error);
        res.status(500).json({ message: 'Error fetching leave requests', error: error.message });
    }
});

/**
 * Admin/HR-only consistency probe for one employee (dev/validation).
 * GET /api/leave-requests/consistency-check?employeeRecordId=<Employee._id>
 */
router.get('/consistency-check', authMiddleware, async (req, res) => {
    try {
        const role = String(req.user?.role || '').toLowerCase();
        if (role !== 'admin' && role !== 'hr') {
            return res.status(403).json({ message: 'Admin or HR only' });
        }
        const key = String(req.query.employeeRecordId || req.query.employeeId || '').trim();
        if (!key) {
            return res.status(400).json({ message: 'employeeRecordId required' });
        }
        const resolved = await resolveLeaveOwnerIds(key, { User, Employee });
        const ownerFilter = buildEmployeeLeaveMongoFilter(resolved);
        if (!ownerFilter || !resolved.employeeRecordId) {
            return res.status(404).json({ message: 'Employee not found', resolved });
        }
        const leaves = await LeaveRequest.find(ownerFilter)
            .select('employee employeeRecordId employeeId employeeName startDate endDate leaveDays importSource leaveType status requestAirfare appliedOn')
            .sort({ startDate: -1 })
            .lean();
        const enriched = await enrichLeaveRowsWithEmployeeIdentity(leaves, { User, Employee });
        const byStatus = enriched.reduce((acc, l) => {
            const s = l.status || 'Unknown';
            acc[s] = (acc[s] || 0) + 1;
            return acc;
        }, {});
        res.json({
            employeeRecordId: resolved.employeeRecordId,
            employeeCode: resolved.employeeCode,
            employeeName: resolved.employeeName,
            ownerIds: resolved.ownerIds,
            totalLeaveRecords: enriched.length,
            byStatus,
            leaves: enriched,
        });
    } catch (error) {
        console.error('consistency-check error:', error);
        res.status(500).json({ message: error.message });
    }
});

// One-Click Manager Decision endpoint for email links (Public / token-secured)
router.get('/decision', async (req, res) => {
    try {
        const { token, action } = req.query;
        if (!token || !action) {
            return res.status(400).send(renderDecisionHtmlPage({
                title: 'Invalid Request',
                heading: 'Invalid Decision Link',
                status: 'Error',
                message: 'The link you clicked is missing required parameters or is incomplete.',
                isSuccess: false
            }));
        }

        const io = req.app.get('io');
        const result = await handleManagerDecision({
            token,
            action,
            io
        });

        if (!result.success) {
            return res.send(renderDecisionHtmlPage({
                title: 'Notice - Leave Request',
                heading: result.alreadyFinal ? 'Notice: Action Already Completed' : 'Action Failed',
                status: result.status || 'Info',
                message: result.message,
                leave: result.leave,
                isSuccess: false
            }));
        }

        const isApproved = result.finalStatus === 'Approved';
        const isRejected = result.finalStatus === 'Rejected';
        return res.send(renderDecisionHtmlPage({
            title: isApproved ? 'Leave Request Approved' : (isRejected ? 'Leave Request Rejected' : 'Response Recorded'),
            heading: isApproved ? 'Leave Request Approved!' : (isRejected ? 'Leave Request Rejected' : 'Response Recorded'),
            status: result.finalStatus,
            message: result.message,
            leave: result.leave,
            managerName: result.managerName,
            isSuccess: true
        }));
    } catch (err) {
        console.error('Error handling manager decision GET:', err);
        res.status(500).send(renderDecisionHtmlPage({
            title: 'Error',
            heading: 'Error Processing Request',
            status: 'Error',
            message: 'An unexpected error occurred while processing your request. Please try again or log in to the Sonashi HRMS.',
            isSuccess: false
        }));
    }
});

// JSON API endpoint for manager decision (from UI or authenticated client)
router.post('/decision', authMiddleware, async (req, res) => {
    try {
        const { token, leaveId, managerEmail, action, remarks } = req.body;
        const io = req.app.get('io');

        const result = await handleManagerDecision({
            token,
            leaveId,
            managerEmail,
            action,
            remarks,
            actorUser: req.user,
            io
        });

        if (!result.success) {
            return res.status(result.alreadyFinal ? 200 : 400).json(result);
        }

        res.json(result);
    } catch (err) {
        console.error('Error handling manager decision POST:', err);
        res.status(500).json({ success: false, message: 'Server error processing manager decision', error: err.message });
    }
});

// Manual trigger for 3-day pending reminders
router.post('/run-reminders', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'admin' && req.user.role !== 'hr') {
            return res.status(403).json({ message: 'Only admin or HR can trigger reminders' });
        }
        const results = await sendThreeDayPendingReminders();
        res.json({ success: true, processed: results.length, details: results });
    } catch (err) {
        console.error('Error triggering reminders:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// Create a new leave request
router.post('/', authMiddleware, async (req, res) => {
    try {
        if (req.user.role === 'viewer' || req.user.role === 'authorize_user') {
            return res.status(403).json({ message: 'This role cannot create leave requests' });
        }

        const {
            employeeId,
            employeeName,
            company,
            department,
            reportingManager,
            approvalManager,
            approvalManagers,
            leaveType,
            startDate,
            endDate,
            reason,
            requestAirfare
        } = req.body;

        let normalizedApprovalManagers = [];
        if (Array.isArray(approvalManagers)) {
            normalizedApprovalManagers = approvalManagers.map(m => String(m).trim()).filter(Boolean);
        } else if (typeof approvalManagers === 'string' && approvalManagers.trim()) {
            normalizedApprovalManagers = approvalManagers.split(',').map(m => m.trim()).filter(Boolean);
        } else if (approvalManager && typeof approvalManager === 'string' && approvalManager.trim()) {
            normalizedApprovalManagers = [approvalManager.trim()];
        }
        const primaryApprovalManager = normalizedApprovalManagers[0] || (typeof approvalManager === 'string' ? approvalManager.trim() : '');

        const resolved = await resolveLeaveEmployeeTarget(employeeId, employeeName, req.user.id);
        const targetUserId = resolved.targetId;
        const resolvedEmployeeName = resolved.employeeName || employeeName || req.user.username;

        let employeeObj = null;
        if (employeeId && isObjectIdStr(String(employeeId))) {
            employeeObj = await Employee.findById(employeeId);
        } else if (req.user && req.user.employeeId) {
            employeeObj = await Employee.findById(req.user.employeeId);
        }

        // Validate dates against Employee's Joining Date (DOJ)
        if (startDate && endDate) {
            const start = new Date(startDate);
            const end = new Date(endDate);
            if (!isNaN(start.getTime()) && !isNaN(end.getTime())) {
                if (!employeeObj && req.user) {
                    employeeObj = await Employee.findOne({
                        $or: [
                            { employeeName: req.user.username },
                            { emailId: req.user.emailId }
                        ]
                    });
                }

                if (employeeObj && employeeObj.doj) {
                    const joiningDate = new Date(employeeObj.doj);
                    joiningDate.setHours(0, 0, 0, 0);
                    start.setHours(0, 0, 0, 0);
                    end.setHours(0, 0, 0, 0);

                    if (start < joiningDate || end < joiningDate) {
                        return res.status(400).json({
                            message: `Leave dates cannot be before the Employee's Joining Date (${joiningDate.toLocaleDateString('en-GB')})`
                        });
                    }
                }
            }
        }

        const isPastLeave = req.body.isPastLeave === true;
        const createChangeStatus = isPastLeave ? 'Approved' : 'Created';
        const createRemarks = isPastLeave
            ? (req.body.changeRemarks || 'Past leave created as approved')
            : (req.body.changeRemarks || 'Leave request created');
        const createEntry = buildChangeEntry(createChangeStatus, req.user, createRemarks);

        // Capture requester role for Admin → Authorize User approval routing
        let requesterRole = '';
        try {
            const ownerUser = await User.findById(targetUserId).select('role').lean();
            requesterRole = ownerUser?.role || req.user.role || '';
        } catch (_) {
            requesterRole = req.user.role || '';
        }

        const newLeaveRequest = new LeaveRequest({
            employee: targetUserId,
            employeeName: resolvedEmployeeName,
            company,
            department,
            reportingManager,
            approvalManager: primaryApprovalManager,
            approvalManagers: normalizedApprovalManagers,
            leaveType,
            startDate: new Date(startDate),
            endDate: new Date(endDate),
            leaveDays: req.body.leaveDays != null && Number.isFinite(Number(req.body.leaveDays))
                ? Number(req.body.leaveDays)
                : excelLeaveDays(startDate, endDate),
            reason,
            status: isPastLeave ? 'Approved' : 'Pending',
            isPastLeave: isPastLeave,
            adminApprovedBy: isPastLeave ? req.user.id : undefined,
            adminApprovedAt: isPastLeave ? new Date() : undefined,
            requestAirfare: req.body.requestAirfare === true || req.body.requestAirfare === 'true',
            requesterRole,
            submittedByUser: req.user?.id || req.user?._id || null,
            changeStatus: createEntry.changeStatus,
            changedBy: createEntry.changedBy,
            changedByUser: createEntry.changedByUser,
            changedOn: createEntry.changedOn,
            changeRemarks: createEntry.remarks,
            statusChangeHistory: [createEntry],
            ...identityFieldsFromEmployee(employeeObj),
        });

        const savedRequest = await newLeaveRequest.save();
        invalidateLeaveListCache();
        await syncEmployeeVacationStatus(savedRequest);

        if (isPastLeave && req.body.visaExpiryDate && employeeId) {
            await Employee.findByIdAndUpdate(employeeId, { visaExpiryDate: new Date(req.body.visaExpiryDate) });
            console.log(`[Leave] Updated Employee ${employeeId} visaExpiryDate to ${req.body.visaExpiryDate}`);
        }

        res.status(201).json(savedRequest);

        const leaveSnapshot = {
            employeeName: savedRequest.employeeName,
            company: savedRequest.company,
            leaveType: savedRequest.leaveType,
            startDate: savedRequest.startDate,
            endDate: savedRequest.endDate,
            reason: savedRequest.reason,
            appliedOn: savedRequest.appliedOn,
            status: savedRequest.status,
        };
        const isAdminLeave = String(requesterRole || '').toLowerCase() === 'admin';

        if (savedRequest.status === 'Pending') {
            // Initiate the multi-manager approval workflow (sends to kailash@sonashi.ae and mahesh@sonashi.ae)
            initAndSendLeaveApprovalWorkflow(savedRequest, {
                transporter: getLeaveTransporter(),
                submitter: req.user,
                io: req.app.get('io')
            }).catch(e => console.error('[LeaveWorkflow] Approval workflow email error:', e?.message || e));

            if (isAdminLeave) {
                sendAdminLeaveSubmittedEmail(savedRequest.toObject ? savedRequest.toObject() : savedRequest, {
                    transporter: getLeaveTransporter(),
                    submitter: req.user,
                }).catch(e => console.error('[AdminLeave] Email to manager error:', e?.message || e));
            }
        }

        if (!isPastLeave) {
            const io = req.app.get('io');
            notifyLeaveSubmitted(io, savedRequest)
                .catch((e) => console.error('[Leave] Notification error:', e));
        }
    } catch (error) {
        console.error('Error creating leave request:', error);
        res.status(400).json({ message: 'Error creating leave request', error: error.message });
    }
});


// Update leave request status (Admin/HOD) or edit request (Employee)
router.put('/:id', authMiddleware, async (req, res) => {
    try {
        const { employeeId, employeeName, company, status, leaveType, startDate, endDate, reason, requestAirfare, changeStatus, changeRemarks } = req.body;
        const updateData = {};

        const oldRequest = await LeaveRequest.findById(req.params.id);
        if (!oldRequest) {
            return res.status(404).json({ message: 'Leave request not found' });
        }

        let requesterRole = String(oldRequest.requesterRole || '').toLowerCase();
        if (!requesterRole && oldRequest.employee) {
            const ownerUser = await User.findById(oldRequest.employee).select('role').lean();
            requesterRole = String(ownerUser?.role || '').toLowerCase();
        }
        const isAdminLeave = requesterRole === 'admin';

        if (req.user.role === 'viewer' || req.user.role === 'authorize_user') {
            const hasFieldEdits = employeeId || employeeName || company || leaveType || startDate || endDate || reason
                || req.body.isPastLeave !== undefined || req.body.requestAirfare !== undefined || req.body.visaExpiryDate;
            if (!status || hasFieldEdits) {
                return res.status(403).json({ message: 'This role can only approve or reject leave requests' });
            }
        }

        // Handle status update (approval/rejection) — only when status is actually changing.
        // The edit form always sends the current status; re-sending "Approved" on an already-
        // approved record must not trigger the approval workflow.
        if (status && status !== oldRequest.status) {
            const userRole = req.user.role;
            const currentStatus = oldRequest.status;
            const actorId = String(req.user._id || req.user.id || '');
            const ownerId = String(oldRequest.employee?._id || oldRequest.employee || '');

            // Nobody may approve/reject their own leave (especially Admin self-approve)
            if (
                actorId &&
                ownerId &&
                actorId === ownerId &&
                (status === 'Approved' || status === 'Rejected' || status === 'HOD Approved')
            ) {
                return res.status(403).json({
                    message:
                        'You cannot approve or reject your own leave request. An Authorize User must review Admin leave requests.',
                });
            }

            // (isAdminLeave already resolved above)

            // Admin leave requests can ONLY be finalized by Authorize Users
            if (
                isAdminLeave &&
                (status === 'Approved' || status === 'Rejected') &&
                userRole !== 'authorize_user'
            ) {
                return res.status(403).json({
                    message:
                        'Admin leave requests can only be approved or rejected by an Authorize User (Kailash / Mahesh).',
                });
            }

            // HOD Approval Logic
            if (userRole === 'hod') {
                if (status === 'Approved' || status === 'HOD Approved') {
                    // HOD can only approve Pending requests
                    if (currentStatus !== 'Pending') {
                        return res.status(400).json({
                            message: 'HOD can only approve requests that are in Pending status'
                        });
                    }
                    // HOD approval moves to "HOD Approved" status
                    updateData.status = 'HOD Approved';
                    updateData.hodApprovedBy = req.user.id;
                    updateData.hodApprovedAt = new Date();
                } else if (status === 'Rejected') {
                    // HOD can reject Pending requests
                    if (currentStatus !== 'Pending') {
                        return res.status(400).json({
                            message: 'HOD can only reject requests that are in Pending status'
                        });
                    }
                    updateData.status = 'Rejected';
                    updateData.hodApprovedBy = req.user.id;
                    updateData.hodApprovedAt = new Date();
                }
            }
            // Final Approval Logic: Admin, Viewer, Authorize User, or an assigned Approval Manager can finalize.
            else if (
                userRole === 'admin' ||
                userRole === 'viewer' ||
                userRole === 'authorize_user' ||
                (oldRequest.approvalManagers || []).some(mgr => {
                    const m = String(mgr || '').trim().toLowerCase();
                    const uName = String(req.user.username || '').trim().toLowerCase();
                    const uEmail = String(req.user.emailId || '').trim().toLowerCase();
                    return m === uName || m === uEmail;
                }) || (oldRequest.approvalManager && (
                    String(oldRequest.approvalManager).trim().toLowerCase() === String(req.user.username || '').trim().toLowerCase() ||
                    String(oldRequest.approvalManager).trim().toLowerCase() === String(req.user.emailId || '').trim().toLowerCase()
                ))
            ) {
                if (status === 'Approved') {
                    // Can approve Pending or HOD Approved requests
                    if (currentStatus !== 'Pending' && currentStatus !== 'HOD Approved') {
                        return res.status(400).json({
                            message: 'Can only approve requests that are in Pending or HOD Approved status'
                        });
                    }
                    // Final approval: Approval from ANY ONE manager is immediately sufficient
                    updateData.status = 'Approved';
                    updateData.adminApprovedBy = req.user.id;
                    updateData.adminApprovedAt = new Date();

                    // Update managerApprovalResponses: mark this manager Approved, and close other pending manager(s)
                    const responses = Array.isArray(oldRequest.managerApprovalResponses) && oldRequest.managerApprovalResponses.length > 0
                        ? oldRequest.managerApprovalResponses.map(r => (r.toObject ? r.toObject() : { ...r }))
                        : [];
                    if (responses.length > 0) {
                        const uEmail = String(req.user.emailId || '').trim().toLowerCase();
                        const uName = String(req.user.username || '').trim().toLowerCase();
                        let idx = responses.findIndex(r => r.managerEmail === uEmail || r.managerName.toLowerCase() === uName);
                        if (idx === -1) idx = 0;
                        const currentMgr = responses[idx];
                        currentMgr.action = 'Approved';
                        currentMgr.respondedAt = new Date();
                        currentMgr.remarks = changeRemarks || `Approved by ${currentMgr.managerName}`;
                        responses.forEach((resp, i) => {
                            if (i !== idx && resp.action === 'Pending') {
                                resp.action = 'Closed';
                                resp.remarks = `Closed automatically after approval by ${currentMgr.managerName}`;
                            }
                        });
                        updateData.managerApprovalResponses = responses;
                        updateData.approvalDecision = {
                            finalStatus: 'Approved',
                            decidedBy: currentMgr.managerName,
                            decidedByEmail: currentMgr.managerEmail,
                            decidedAt: new Date(),
                            remarks: currentMgr.remarks
                        };
                    }
                } else if (status === 'Rejected') {
                    // Can reject Pending or HOD Approved requests
                    if (currentStatus !== 'Pending' && currentStatus !== 'HOD Approved') {
                        return res.status(400).json({
                            message: 'Can only reject requests that are in Pending or HOD Approved status'
                        });
                    }

                    const responses = Array.isArray(oldRequest.managerApprovalResponses) && oldRequest.managerApprovalResponses.length > 0
                        ? oldRequest.managerApprovalResponses.map(r => (r.toObject ? r.toObject() : { ...r }))
                        : [];
                    if (responses.length > 0) {
                        const uEmail = String(req.user.emailId || '').trim().toLowerCase();
                        const uName = String(req.user.username || '').trim().toLowerCase();
                        let idx = responses.findIndex(r => r.managerEmail === uEmail || r.managerName.toLowerCase() === uName);
                        if (idx === -1) idx = 0;
                        const currentMgr = responses[idx];
                        currentMgr.action = 'Rejected';
                        currentMgr.respondedAt = new Date();
                        currentMgr.remarks = changeRemarks || `Rejected by ${currentMgr.managerName}`;

                        const allRejected = responses.every(r => r.action === 'Rejected');
                        if (allRejected) {
                            // If both reject, mark it Rejected
                            updateData.status = 'Rejected';
                            updateData.adminApprovedBy = req.user.id;
                            updateData.adminApprovedAt = new Date();
                            updateData.approvalDecision = {
                                finalStatus: 'Rejected',
                                decidedBy: currentMgr.managerName,
                                decidedByEmail: currentMgr.managerEmail,
                                decidedAt: new Date(),
                                remarks: currentMgr.remarks
                            };
                        } else {
                            // If one manager rejects while the other is still pending, keep the overall request Pending!
                            updateData.status = 'Pending';
                            updateData._singleRejectionRemarks = `${currentMgr.managerName} recorded rejection. Request remains Pending awaiting other manager decision.`;
                        }
                        updateData.managerApprovalResponses = responses;
                    } else {
                        updateData.status = 'Rejected';
                        updateData.adminApprovedBy = req.user.id;
                        updateData.adminApprovedAt = new Date();
                    }
                }
            }
            // Regular employees cannot change status
            else {
                // Employees can only edit their own pending requests (not status)
                // Status changes are ignored for regular employees
            }
        }

        const singleRejectionRemarks = updateData._singleRejectionRemarks || '';
        delete updateData._singleRejectionRemarks;

        // Handle other field updates (for employee editing their own request).
        // employeeId from the form is Employee._id — resolve to User._id (or Employee._id if no User).
        if (employeeId && isObjectIdStr(String(employeeId))) {
            const resolved = await resolveLeaveEmployeeTarget(employeeId, employeeName, null);
            if (resolved.targetId) {
                updateData.employee = resolved.targetId;
            }
            if (resolved.employeeName) {
                updateData.employeeName = resolved.employeeName;
            }
            const empForIdentity = await Employee.findById(employeeId).select('_id employeeId').lean();
            if (empForIdentity) {
                Object.assign(updateData, identityFieldsFromEmployee(empForIdentity));
            } else {
                const asUser = await User.findById(employeeId).select('employeeId').lean();
                if (asUser?.employeeId) {
                    const linked = await Employee.findById(asUser.employeeId).select('_id employeeId').lean();
                    if (linked) Object.assign(updateData, identityFieldsFromEmployee(linked));
                }
            }
        }
        if (employeeName && updateData.employeeName === undefined) updateData.employeeName = employeeName;
        if (company) updateData.company = company;
        if (req.body.department !== undefined) updateData.department = req.body.department;
        if (req.body.reportingManager !== undefined) updateData.reportingManager = req.body.reportingManager;
        if (req.body.approvalManagers !== undefined || req.body.approvalManager !== undefined) {
            let normalized = [];
            if (Array.isArray(req.body.approvalManagers)) {
                normalized = req.body.approvalManagers.map(m => String(m).trim()).filter(Boolean);
            } else if (typeof req.body.approvalManagers === 'string' && req.body.approvalManagers.trim()) {
                normalized = req.body.approvalManagers.split(',').map(m => m.trim()).filter(Boolean);
            } else if (req.body.approvalManager && typeof req.body.approvalManager === 'string' && req.body.approvalManager.trim()) {
                normalized = [req.body.approvalManager.trim()];
            }
            updateData.approvalManagers = normalized;
            updateData.approvalManager = normalized[0] || (typeof req.body.approvalManager === 'string' ? req.body.approvalManager.trim() : '');
        }
        if (leaveType) updateData.leaveType = leaveType;
        if (startDate) {
            const parsed = new Date(startDate);
            if (!Number.isNaN(parsed.getTime())) updateData.startDate = parsed;
        }
        if (endDate) {
            const parsed = new Date(endDate);
            if (!Number.isNaN(parsed.getTime())) updateData.endDate = parsed;
        }
        if (reason) updateData.reason = reason;
        if (req.body.isPastLeave !== undefined) {
            updateData.isPastLeave = req.body.isPastLeave === true || req.body.isPastLeave === 'true';
        }
        if (req.body.requestAirfare !== undefined) {
            updateData.requestAirfare = req.body.requestAirfare === true || req.body.requestAirfare === 'true';
        }

        if (req.body.visaExpiryDate) {
            let employeeObjId = null;
            if (employeeId) {
                employeeObjId = employeeId;
            } else if (oldRequest.employee) {
                const user = await User.findById(oldRequest.employee).populate('employeeId');
                if (user && user.employeeId) {
                    employeeObjId = user.employeeId._id || user.employeeId;
                } else {
                    const usr = await User.findById(oldRequest.employee);
                    if (usr) {
                        const emp = await Employee.findOne({
                            $or: [
                                { employeeName: usr.username },
                                { emailId: usr.emailId }
                            ]
                        });
                        if (emp) {
                            employeeObjId = emp._id;
                        }
                    }
                }
            }
            if (employeeObjId) {
                await Employee.findByIdAndUpdate(employeeObjId, { visaExpiryDate: new Date(req.body.visaExpiryDate) });
                console.log(`[Leave] Updated Employee ${employeeObjId} visaExpiryDate to ${req.body.visaExpiryDate} on leave update`);
            }
        }

        const effectiveStart = updateData.startDate || oldRequest.startDate;
        const effectiveEnd = updateData.endDate || oldRequest.endDate;
        if (updateData.startDate || updateData.endDate) {
            if (req.body.leaveDays != null && Number.isFinite(Number(req.body.leaveDays))) {
                updateData.leaveDays = Number(req.body.leaveDays);
            } else if (oldRequest.importSource !== 'excel-master-tracker') {
                updateData.leaveDays = excelLeaveDays(effectiveStart, effectiveEnd);
            }
        }

        // Validate dates against Employee's Joining Date (DOJ)
        if (effectiveStart && effectiveEnd) {
            const start = new Date(effectiveStart);
            const end = new Date(effectiveEnd);
            if (!isNaN(start.getTime()) && !isNaN(end.getTime())) {
                let employeeObj = null;
                if (employeeId) {
                    employeeObj = await Employee.findById(employeeId);
                } else if (oldRequest.employee) {
                    const user = await User.findById(oldRequest.employee).populate('employeeId');
                    if (user && user.employeeId) {
                        employeeObj = user.employeeId;
                    } else {
                        const usr = await User.findById(oldRequest.employee);
                        if (usr) {
                            employeeObj = await Employee.findOne({
                                $or: [
                                    { employeeName: usr.username },
                                    { emailId: usr.emailId }
                                ]
                            });
                        }
                    }
                }

                if (employeeObj && employeeObj.doj) {
                    const joiningDate = new Date(employeeObj.doj);
                    joiningDate.setHours(0, 0, 0, 0);
                    start.setHours(0, 0, 0, 0);
                    end.setHours(0, 0, 0, 0);

                    if (start < joiningDate || end < joiningDate) {
                        return res.status(400).json({
                            message: `Leave dates cannot be before the Employee's Joining Date (${joiningDate.toLocaleDateString('en-GB')})`
                        });
                    }
                }
            }
        }

        // Derive Change Status audit (Created / Modified / Approved / Rejected / Cancelled / Error)
        let auditStatus = null;
        let auditRemarks = singleRejectionRemarks || changeRemarks || '';
        if (changeStatus && CHANGE_STATUSES.includes(changeStatus)) {
            auditStatus = changeStatus;
        } else if (updateData.status === 'Rejected') {
            auditStatus = 'Rejected';
            auditRemarks = auditRemarks || 'Leave request rejected';
        } else if (updateData.status === 'Cancelled') {
            auditStatus = 'Cancelled';
            auditRemarks = auditRemarks || 'Leave request cancelled';
        } else if (updateData.status === 'Approved' || updateData.status === 'HOD Approved') {
            auditStatus = 'Approved';
            auditRemarks = auditRemarks || (updateData.status === 'HOD Approved' ? 'HOD approved leave request' : 'Leave request approved');
        } else if (
            singleRejectionRemarks ||
            updateData.startDate ||
            updateData.endDate ||
            updateData.leaveType ||
            updateData.reason ||
            updateData.employeeName ||
            updateData.company ||
            updateData.department !== undefined ||
            updateData.reportingManager !== undefined ||
            updateData.requestAirfare !== undefined ||
            updateData.isPastLeave !== undefined
        ) {
            auditStatus = 'Modified';
            if (!auditRemarks) {
                if (updateData.endDate && !updateData.startDate) {
                    auditRemarks = 'Leave end date updated';
                } else {
                    auditRemarks = 'Leave request modified';
                }
            }
        }

        let historyEntry = null;
        if (auditStatus) {
            historyEntry = applyChangeAudit(updateData, auditStatus, req.user, auditRemarks);
        }

        const updateOps = Object.keys(updateData).length
            ? (historyEntry
                ? { $set: updateData, $push: { statusChangeHistory: historyEntry } }
                : { $set: updateData })
            : null;

        if (!updateOps) {
            return res.json(oldRequest);
        }

        const updatedRequest = await LeaveRequest.findByIdAndUpdate(
            req.params.id,
            updateOps,
            { new: true, runValidators: true }
        ).populate('employee', 'username emailId')
            .populate('hodApprovedBy', 'username')
            .populate('adminApprovedBy', 'username')
            .populate('changedByUser', 'username');

        invalidateLeaveListCache();
        await syncEmployeeVacationStatus(updatedRequest);

        if (updateData.status === 'HOD Approved' || updateData.status === 'Approved' || updateData.status === 'Rejected') {
            if (isAdminLeave) {
                if (updateData.status === 'Approved') {
                    sendAdminLeaveApprovedEmail(updatedRequest.toObject ? updatedRequest.toObject() : updatedRequest, {
                        manager: req.user,
                        remarks: auditRemarks,
                        transporter: getLeaveTransporter(),
                    }).catch(e => console.error('[AdminLeave] Approved email error:', e?.message || e));
                } else if (updateData.status === 'Rejected') {
                    sendAdminLeaveRejectedEmail(updatedRequest.toObject ? updatedRequest.toObject() : updatedRequest, {
                        manager: req.user,
                        remarks: auditRemarks,
                        transporter: getLeaveTransporter(),
                    }).catch(e => console.error('[AdminLeave] Rejected email error:', e?.message || e));
                }
            } else {
                sendLeaveStatusToEmployee(updatedRequest, updateData.status)
                    .then(() => console.log('[Leave] Employee status email sent'))
                    .catch(e => console.error('[Leave] Employee status email error:', e));
            }

            // Always notify the employee when leave request is approved
            if (updateData.status === 'Approved') {
                sendLeaveApprovalConfirmationToEmployee(updatedRequest.toObject ? updatedRequest.toObject() : updatedRequest, {
                    manager: req.user,
                    remarks: auditRemarks,
                    transporter: getLeaveTransporter(),
                }).catch(e => console.error('[Leave] Employee approval confirmation email error:', e?.message || e));

                // Notify HR (hr@sonashi.ae) & Admin that leave has been approved and is ready for HR review
                const transporter = getLeaveTransporter();
                if (transporter) {
                    const approverName = updatedRequest.approvalDecision?.decidedBy || actorName(req.user);
                    sendAdminHrNotification({
                        leave: updatedRequest.toObject ? updatedRequest.toObject() : updatedRequest,
                        managerName: approverName,
                        action: 'Approved',
                        overallStatus: 'Approved',
                        remarks: auditRemarks,
                        transporter,
                        sender: `"Sonashi HRMS" <${process.env.EMAIL_USER}>`,
                    }).catch(e => console.error('[LeaveWorkflow] HR approval email error:', e?.message || e));
                }
            }

            const io = req.app.get('io');
            notifyLeaveStatusChange(io, updatedRequest, updateData.status, req.user.role)
                .catch((e) => console.error('[Leave] Status notification error:', e));
        } else if (updateData.managerApprovalResponses && auditRemarks && auditRemarks.includes('recorded rejection')) {
            const io = req.app.get('io');
            if (io) {
                notifyLeaveStatusChange(io, updatedRequest, 'Pending (1 Rejection)', req.user.username || req.user.role)
                    .catch((e) => console.error('[Leave] Status notification error:', e));
            }
        }

        res.json(updatedRequest);
    } catch (error) {
        console.error('Error updating leave request:', error);
        try {
            // Best-effort Error audit when update fails after leave was found
            if (req.params?.id && req.user) {
                const errEntry = buildChangeEntry('Error', req.user, error.message || 'Error updating leave request');
                await LeaveRequest.findByIdAndUpdate(req.params.id, {
                    $set: {
                        changeStatus: errEntry.changeStatus,
                        changedBy: errEntry.changedBy,
                        changedByUser: errEntry.changedByUser,
                        changedOn: errEntry.changedOn,
                        changeRemarks: errEntry.remarks,
                    },
                    $push: { statusChangeHistory: errEntry },
                });
            }
        } catch (auditErr) {
            console.error('Error writing leave Error audit:', auditErr);
        }
        res.status(400).json({ message: 'Error updating leave request', error: error.message });
    }
});

// Revert (cancel) an unavailed approved leave — credits balance back by excluding from entitlement calculations
router.post('/:id/revert', authMiddleware, async (req, res) => {
    try {
        const allowedRoles = ['admin', 'hr', 'hod', 'viewer', 'authorize_user'];
        if (!allowedRoles.includes(req.user.role)) {
            return res.status(403).json({ message: 'You do not have permission to revert leave requests' });
        }

        const leaveRequest = await LeaveRequest.findById(req.params.id);
        if (!leaveRequest) {
            return res.status(404).json({ message: 'Leave request not found' });
        }

        if (!['Approved', 'HOD Approved'].includes(leaveRequest.status)) {
            return res.status(400).json({
                message: 'Only approved leave requests can be reverted',
            });
        }

        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const start = new Date(leaveRequest.startDate);
        start.setHours(0, 0, 0, 0);

        if (start <= today) {
            return res.status(400).json({
                message: 'Leave cannot be reverted once it has started or been availed. Revert is only allowed for future (unavailed) leave.',
            });
        }

        const creditedDays = calculateWorkingDays(leaveRequest.startDate, leaveRequest.endDate);

        const cancelEntry = buildChangeEntry(
            'Cancelled',
            req.user,
            req.body.changeRemarks || 'Leave reverted / cancelled'
        );

        const updatedRequest = await LeaveRequest.findByIdAndUpdate(
            req.params.id,
            {
                $set: {
                    status: 'Cancelled',
                    cancelledAt: new Date(),
                    cancelledBy: req.user._id || req.user.id,
                    changeStatus: cancelEntry.changeStatus,
                    changedBy: cancelEntry.changedBy,
                    changedByUser: cancelEntry.changedByUser,
                    changedOn: cancelEntry.changedOn,
                    changeRemarks: cancelEntry.remarks,
                },
                $push: { statusChangeHistory: cancelEntry },
            },
            { new: true, runValidators: true }
        )
            .populate('employee', 'username emailId')
            .populate('hodApprovedBy', 'username')
            .populate('adminApprovedBy', 'username')
            .populate('cancelledBy', 'username')
            .populate('changedByUser', 'username');

        invalidateLeaveListCache();
        await syncEmployeeVacationStatus(updatedRequest);

        const io = req.app.get('io');
        notifyLeaveStatusChange(io, updatedRequest, 'Cancelled', req.user.role)
            .catch((e) => console.error('[Leave] Revert notification error:', e));

        sendLeaveStatusToEmployee(updatedRequest, 'Cancelled')
            .then(() => console.log('[Leave] Revert email sent'))
            .catch(e => console.error('[Leave] Revert email error:', e));

        res.json({
            message: 'Leave reverted successfully. Leave balance has been credited back.',
            creditedDays,
            leaveRequest: updatedRequest,
        });
    } catch (error) {
        console.error('Error reverting leave request:', error);
        res.status(400).json({ message: 'Error reverting leave request', error: error.message });
    }
});

// Delete leave request
router.delete('/:id', authMiddleware, async (req, res) => {
    try {
        if (req.user.role === 'viewer' || req.user.role === 'authorize_user') {
            return res.status(403).json({ message: 'This role cannot delete leave requests' });
        }

        const deletedRequest = await LeaveRequest.findByIdAndDelete(req.params.id);
        if (!deletedRequest) {
            return res.status(404).json({ message: 'Leave request not found' });
        }
        invalidateLeaveListCache();
        await subtractDeletedImportedLeaveFromYearMap(deletedRequest);
        await syncEmployeeVacationStatus(deletedRequest);
        res.json({ message: 'Leave request deleted successfully' });
    } catch (error) {
        console.error('Error deleting leave request:', error);
        res.status(500).json({ message: 'Error deleting leave request', error: error.message });
    }
});

// Bulk delete leave requests
router.post('/bulk-delete', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'admin' && req.user.role !== 'hr') {
            return res.status(403).json({ message: 'Only Admin and HR can bulk delete leave requests' });
        }

        const { ids } = req.body;
        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ message: 'No leave request IDs provided' });
        }

        const toDelete = await LeaveRequest.find({ _id: { $in: ids } }).lean();
        const result = await LeaveRequest.deleteMany({ _id: { $in: ids } });
        invalidateLeaveListCache();
        for (const row of toDelete) {
            await subtractDeletedImportedLeaveFromYearMap(row);
        }
        const seen = new Set();
        for (const row of toDelete) {
            const key = String(row.employeeRecordId || row.employee || row.employeeId || row.employeeName || '');
            if (key && seen.has(key)) continue;
            if (key) seen.add(key);
            await syncEmployeeVacationStatus(row);
        }
        res.json({ message: `Successfully deleted ${result.deletedCount} leave requests`, deletedCount: result.deletedCount });
    } catch (error) {
        console.error('Error bulk deleting leave requests:', error);
        res.status(500).json({ message: 'Error bulk deleting leave requests', error: error.message });
    }
});

// Bulk import leave requests
router.post('/bulk-import', authMiddleware, async (req, res) => {
    try {
        if (req.user.role !== 'admin' && req.user.role !== 'hr') {
            return res.status(403).json({ message: 'Only Admin and HR can bulk import leave requests' });
        }

        const { leaves } = req.body;
        if (!Array.isArray(leaves) || leaves.length === 0) {
            return res.status(400).json({ message: 'No leave data provided' });
        }

        const newLeaves = [];
        const errors = [];

        // Pre-fetch all users and employees to map employeeId to User _id or Employee _id
        const Employee = require('../models/Employee'); // Ensure Employee model is available
        const employees = await Employee.find({}).lean();
        const users = await User.find({}).lean();

        const empIdMap = {}; // Maps "idmo-032" -> Employee
        const empNameMap = {}; // Maps "pawan jaikishin" -> Employee

        employees.forEach(e => {
            if (e.employeeId) empIdMap[String(e.employeeId).toLowerCase()] = e;
            if (e.employeeName) empNameMap[String(e.employeeName).toLowerCase().replace(/[\s_.-]/g, '')] = e;
        });

        const userByEmpObjIdMap = {}; // Maps Employee._id -> User
        const userNameMap = {}; // Maps "pawan" -> User

        users.forEach(u => {
            if (u.employeeId) userByEmpObjIdMap[String(u.employeeId)] = u;
            if (u.username) userNameMap[String(u.username).toLowerCase().replace(/[\s_.-]/g, '')] = u;
        });

        const existingApproved = await LeaveRequest.find({
            status: { $in: ['Approved', 'HOD Approved'] },
        })
            .select('employee employeeRecordId employeeId startDate endDate')
            .lean();
        const existingByKey = new Map();
        existingApproved.forEach((row) => {
            const start = row.startDate ? new Date(row.startDate).toISOString().slice(0, 10) : '';
            const end = row.endDate ? new Date(row.endDate).toISOString().slice(0, 10) : start;
            const owner = String(row.employeeRecordId || row.employee || '');
            if (start && owner) existingByKey.set(`${owner}|${start}|${end}`, row);
            if (row.employeeId && start) {
                existingByKey.set(`${String(row.employeeId).toLowerCase()}|${start}|${end}`, row);
            }
        });
        const seenImportKeys = new Set();
        let skippedDuplicates = 0;

        for (let i = 0; i < leaves.length; i++) {
            const row = leaves[i];
            try {
                let targetUserId = null;
                const rawId = String(row.employeeId || '').toLowerCase();
                const rawName = String(row.employeeName || '').toLowerCase().replace(/[\s_.-]/g, '');

                // 1. Try matching by real Employee ID (e.g., idmo-032)
                let matchedEmp = null;
                if (rawId && empIdMap[rawId]) {
                    matchedEmp = empIdMap[rawId];
                }

                // 2. Try matching by Name exactly (if ID was a serial number like "1")
                if (!matchedEmp && rawName) {
                    matchedEmp = empNameMap[rawName];
                }

                // 3. Try fuzzy matching name (e.g. if Excel says "PAWAN JAIKISHIN KOTAI" but DB has "Pawan Jaikishin")
                if (!matchedEmp && rawName) {
                    const possibleEmps = employees.filter(e => {
                        const dbName = String(e.employeeName).toLowerCase().replace(/[\s_.-]/g, '');
                        return dbName.includes(rawName) || rawName.includes(dbName);
                    });
                    if (possibleEmps.length > 0) matchedEmp = possibleEmps[0];
                }

                // Now resolve to a User ID (or fallback to Employee ID)
                if (matchedEmp) {
                    const linkedUser = userByEmpObjIdMap[String(matchedEmp._id)];
                    targetUserId = linkedUser ? linkedUser._id : matchedEmp._id;
                } else if (rawName && userNameMap[rawName]) {
                    targetUserId = userNameMap[rawName]._id;
                }

                if (!targetUserId) {
                    const empText = row.employeeId ? `${row.employeeName} (ID: ${row.employeeId})` : `"${row.employeeName}"`;
                    errors.push(`[Sheet ${row.sheetName || 'Unknown'}] Row ${row.rowNumber || 'Unknown'}: Employee ${empText} was not found in the database. Please ensure the name matches the system.`);
                    continue;
                }

                let startDate = row.startDate ? new Date(row.startDate) : null;
                let endDate = row.endDate ? new Date(row.endDate) : null;

                if (!startDate || isNaN(startDate.getTime())) {
                    errors.push(`[Sheet ${row.sheetName || 'Unknown'}] Row ${row.rowNumber || 'Unknown'}: Missing or invalid start date for "${row.employeeName}".`);
                    continue;
                }
                if (!endDate || isNaN(endDate.getTime())) {
                    endDate = startDate; // fallback to single day
                }

                const startKey = startDate.toISOString().slice(0, 10);
                const endKey = endDate.toISOString().slice(0, 10);
                const ownerKey = String(matchedEmp?._id || targetUserId);
                const codeKey = String(matchedEmp?.employeeId || rawId || '').toLowerCase();
                const dupKeys = [
                    `${ownerKey}|${startKey}|${endKey}`,
                    codeKey ? `${codeKey}|${startKey}|${endKey}` : '',
                ].filter(Boolean);
                if (dupKeys.some((k) => seenImportKeys.has(k) || existingByKey.has(k))) {
                    skippedDuplicates += 1;
                    continue;
                }
                dupKeys.forEach((k) => seenImportKeys.add(k));

                const leaveDaysRaw = row.leaveDays != null ? Number(row.leaveDays) : null;

                newLeaves.push({
                    employee: targetUserId,
                    employeeName: matchedEmp?.employeeName || row.employeeName || row.employeeId || 'Unknown Employee',
                    company: row.company || 'Unknown Company',
                    department: matchedEmp?.department || row.department || '',
                    reportingManager: matchedEmp?.reportingManager || row.reportingManager || '',
                    leaveType: row.leaveType || 'Personal Leave',
                    startDate: startDate,
                    endDate: endDate,
                    leaveDays: Number.isFinite(leaveDaysRaw) ? leaveDaysRaw : undefined,
                    importSource: 'excel-master-tracker',
                    reason: row.reason || 'Imported from Excel',
                    status: row.status || 'Approved', // Defaults to Approved for imported history
                    isPastLeave: true,
                    requestAirfare: row.requestAirfare === true || String(row.requestAirfare).toLowerCase() === 'yes' || String(row.requestAirfare).toLowerCase() === 'true',
                    appliedOn: row.appliedOn ? new Date(row.appliedOn) : new Date(),
                    adminApprovedBy: req.user.id,
                    adminApprovedAt: new Date(),
                    ...identityFieldsFromEmployee(matchedEmp),
                });
            } catch (err) {
                errors.push(`[Sheet ${row.sheetName || 'Unknown'}] Row ${row.rowNumber || 'Unknown'}: Failed to process "${row.employeeName}" - ${err.message}`);
            }
        }

        if (newLeaves.length > 0) {
            await LeaveRequest.insertMany(newLeaves);
            invalidateLeaveListCache();
            const synced = new Set();
            for (const row of newLeaves) {
                const key = String(row.employeeRecordId || row.employee || row.employeeId || row.employeeName || '');
                if (key && synced.has(key)) continue;
                if (key) synced.add(key);
                await syncEmployeeVacationStatus(row);
            }
        }

        res.json({
            message: `Successfully imported ${newLeaves.length} leave requests.`,
            errors: errors.length > 0 ? errors : undefined,
            importedCount: newLeaves.length,
            skippedDuplicates,
        });
    } catch (error) {
        console.error('Error bulk importing leave requests:', error);
        res.status(500).json({ message: 'Error bulk importing leave requests', error: error.message });
    }
});

module.exports = router;
