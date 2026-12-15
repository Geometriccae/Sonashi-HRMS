const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const xlsx = require('xlsx');
const SalarySlip = require('../models/SalarySlip');
const User = require('../models/User');
const Employee = require('../models/Employee');
const Attendance = require('../models/Attendance');
const LeaveRequest = require('../models/LeaveRequest');
const jwt = require("jsonwebtoken");
const mongoose = require('mongoose');
const { ensureUploadSubdir } = require('../utils/uploadsPath');
const { getPayrollPeriod } = require('../utils/payrollPayableDays');
const {
    isSalarySlipEligibleForMonth,
    FULL_MONTH_LEAVE_REASON,
} = require('../utils/salarySlipEligibility');
const { applyEffectiveVacationStatuses } = require('../utils/vacationStatusFromDates');
const { matchSlipsToEmployees } = require('../utils/sifSalaryReportRows');
const { generateSalarySlipsForMonth, payrollEmailForEmployee } = require('../utils/generateSalarySlips');
const {
    PAYSLIP_EMPLOYEE_FIELDS,
    buildPayslipEmployeeDetails,
} = require('../utils/payslipEmployeeDetails');

// One-time cleanup to remove stale database indexes that cause import failures
SalarySlip.on('index', (err) => {
    if (err) console.error('SalarySlip Index Error:', err);
});

// Helper to remove the stale legacy index if it exists in the user's DB
const cleanupLegacyIndex = async () => {
    try {
        const collection = mongoose.connection.db.collection('salaryslips');
        const indexes = await collection.indexes();
        if (indexes.some(idx => idx.name === 'employeeId_1_month_1_year_1')) {
            await collection.dropIndex('employeeId_1_month_1_year_1');
            console.log('Successfully dropped stale legacy index: employeeId_1_month_1_year_1');
        }
    } catch (e) {
        // Index might not exist or connection not ready yet, which is fine
    }
};

// Monitor connection to perform cleanup
mongoose.connection.on('open', cleanupLegacyIndex);

// Enhanced helper to get user data from request
function getUserDataFromReq(req) {
    const defaultData = { userId: null, emailId: null };
    if (!req) return defaultData;

    try {
        const authHeader = req.headers && req.headers.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
            const token = authHeader.split(' ')[1];
            if (token === 'null' || token === 'undefined') {
                console.log('getUserDataFromReq - Token is null or undefined');
                return defaultData;
            }

            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            if (decoded && decoded.id) {
                return {
                    userId: String(decoded.id),
                    emailId: decoded.emailId ? String(decoded.emailId).toLowerCase() : "",
                    role: decoded.role ? String(decoded.role).toLowerCase() : null
                };
            }
        } else {
            console.log('getUserDataFromReq - No valid Authorization header found');
        }
    } catch (e) {
        console.log('getUserDataFromReq - Token verification failed:', e.message);
    }

    const body = req.body || {};
    const query = req.query || {};
    const userId = body.userId || query.userId || null;
    const emailId = body.emailId || query.emailId || null;

    return {
        userId: userId ? String(userId) : null,
        emailId: emailId ? String(emailId).toLowerCase() : null
    };
}

// Middleware to check admin role
const requireAdmin = async (req, res, next) => {
    try {
        const userData = getUserDataFromReq(req);
        console.log('requireAdmin - userData:', userData);

        if (!userData || !userData.userId) {
            console.log('requireAdmin - No userId found, returning 401');
            return res.status(401).json({ message: 'Unauthorized - No valid token provided' });
        }

        const user = await User.findById(userData.userId).lean();

        let userRole = '';
        if (user) {
            userRole = String(user.role || '').toLowerCase();
        } else if (userData.role) {
            // Fallback to token role if DB lookup fails but token is valid
            userRole = userData.role;
        }

        if (userRole !== 'admin' && userRole !== 'hod' && userRole !== 'hr') {
            console.log('requireAdmin - Access denied for role:', userRole);
            return res.status(403).json({ message: 'Administrative access required' });
        }

        if (user) req.user = user;
        else req.user = { _id: userData.userId, role: userRole }; // Minimal user object for read routes
        next();
    } catch (e) {
        console.error('requireAdmin - Error:', e.message);
        res.status(500).json({ message: "Authentication internal error: " + e.message });
    }
};

// Multer setup — outer Hostinger uploads root
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, ensureUploadSubdir()),
    filename: (req, file, cb) => cb(null, `salary-import-${Date.now()}${path.extname(file.originalname)}`)
});
const upload = multer({ storage });

// Middleware to check strictly admin or HOD role (no HR)
const requireStrictAdmin = async (req, res, next) => {
    try {
        const userData = getUserDataFromReq(req);
        if (!userData || !userData.userId) return res.status(401).json({ message: 'Unauthorized' });

        const user = await User.findById(userData.userId).lean();

        let userRole = '';
        if (user) {
            userRole = String(user.role || '').toLowerCase();
        } else if (userData.role) {
            userRole = userData.role;
        }

        if (userRole !== 'admin' && userRole !== 'hod') {
            return res.status(403).json({ message: 'Admin or HOD access required for this action' });
        }

        if (user) req.user = user;
        else req.user = { _id: userData.userId, role: userRole };
        next();
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
};

// Manual Create
router.post('/create', requireStrictAdmin, async (req, res) => {
    try {
        const slipData = { ...req.body, uploadedBy: req.user._id };
        if (!slipData.emailId) return res.status(400).json({ message: 'Email ID is required' });

        const email = String(slipData.emailId).trim().toLowerCase();
        const month = slipData.month;
        const year = slipData.year;

        if (month && year) {
            const period = getPayrollPeriod(month, year);
            if (period) {
                const monthEndInclusive = new Date(period.end);
                monthEndInclusive.setHours(23, 59, 59, 999);
                let emp = await Employee.findOne({ emailId: email }).lean();
                if (!emp && slipData.employeeId) {
                    emp = await Employee.findOne({ employeeId: String(slipData.employeeId).trim() }).lean();
                }
                if (!emp && slipData.employeeName) {
                    emp = await Employee.findOne({ employeeName: String(slipData.employeeName).trim() }).lean();
                }
                if (emp) {
                    const [attendanceRecords, leaveRequests] = await Promise.all([
                        Attendance.find({
                            employee: emp._id,
                            date: { $gte: period.start, $lte: monthEndInclusive },
                        }).lean(),
                        LeaveRequest.find({
                            status: { $in: ['Approved', 'HOD Approved'] },
                            startDate: { $lte: monthEndInclusive },
                            endDate: { $gte: period.start },
                        })
                            .populate('employee', 'employeeId username emailId')
                            .lean(),
                    ]);
                    const eligibility = isSalarySlipEligibleForMonth({
                        employee: emp,
                        month,
                        year,
                        attendanceRecords,
                        leaveRequests,
                    });
                    if (!eligibility.eligible) {
                        return res.status(400).json({
                            message: eligibility.reason || FULL_MONTH_LEAVE_REASON,
                        });
                    }
                }
            }
        }

        const slip = await SalarySlip.findOneAndUpdate(
            { emailId: email, month: slipData.month, year: slipData.year },
            { ...slipData, emailId: email },
            { upsert: true, new: true }
        );
        res.status(201).json(slip);
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
});

// Admin: Auto-generate slips for all active employees
router.post('/generate-bulk', requireStrictAdmin, async (req, res) => {
    try {
        const { month, year } = req.body;
        if (!month || !year) {
            return res.status(400).json({ message: 'Month and Year are required' });
        }

        const outcome = await generateSalarySlipsForMonth({
            month,
            year,
            uploadedBy: req.user._id,
        });
        if (!outcome.ok) {
            return res.status(400).json({ message: outcome.message });
        }

        res.json({
            message: outcome.message,
            count: outcome.count,
            results: outcome.results.map((r) => r.email || r),
            skipped: outcome.skipped,
            errors: outcome.errors.length > 0 ? outcome.errors : undefined,
        });
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
});

// Admin: Bulk Import Salary Slips
router.post('/import', requireStrictAdmin, upload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ message: 'No file uploaded' });

        const workbook = xlsx.readFile(req.file.path);
        const sheetName = workbook.SheetNames[0];
        const sheet = workbook.Sheets[sheetName];
        const data = xlsx.utils.sheet_to_json(sheet, { header: 0, defval: '' });

        const monthValue = String(req.body.month || '').trim();
        const yearValue = String(req.body.year || '').trim();

        if (!monthValue || !yearValue) return res.status(400).json({ message: 'Month and Year are required' });

        const results = [];
        const errors = [];

        // Exact match mapping based on user error logs
        const fieldMappings = {
            employeeName: ['Employee Name', 'Name', 'FullName', 'EmployeeName'],
            emailId: ['Employee Email ID', 'Email ID', 'Email', 'User Email', 'EmailId', 'Mail', 'id'],
            designation: ['Designation', 'Project Manager', 'Designation Name', 'DesignationName'],
            basicPay: ['Basic Pay (₹)', 'Basic Pay', 'Basic Salary', 'BasicPay', 'Basic'],
            hra: ['HRA (₹)', 'HRA', 'House Rent Allowance', 'HRA Amount'],
            deductionsPFTax: ['Deductions (₹)', 'Deductions', 'Deduction', 'PF / Tax', 'PF', 'Tax', 'PF/Tax'],
            netSalary: ['Net Salary (₹)', 'Net Salary', 'Total Salary', 'Total Payable', 'NetSalary']
        };

        const parseNum = (val) => {
            if (typeof val === 'number') return val;
            if (!val) return 0;
            const cleaned = String(val).replace(/[^0-9.-]/g, '');
            const parsed = parseFloat(cleaned);
            return isNaN(parsed) ? 0 : parsed;
        };

        for (const row of data) {
            try {
                if (!row) continue;
                const rowKeys = Object.keys(row);

                const getRowVal = (possibleKeys) => {
                    const foundKey = rowKeys.find(k => {
                        const cleanK = String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
                        return possibleKeys.some(pk => {
                            const cleanPk = pk.toLowerCase().replace(/[^a-z0-9]/g, '');
                            return cleanK === cleanPk || cleanK.includes(cleanPk);
                        });
                    });
                    return foundKey ? row[foundKey] : undefined;
                };

                const rawEmail = getRowVal(fieldMappings.emailId);
                if (!rawEmail && !getRowVal(fieldMappings.employeeName)) continue;
                if (!rawEmail) {
                    errors.push({ row, error: "Email ID not found in row" });
                    continue;
                }

                const slipData = {
                    employeeName: String(getRowVal(fieldMappings.employeeName) || 'Unknown').trim(),
                    emailId: String(rawEmail).trim().toLowerCase(),
                    designation: String(getRowVal(fieldMappings.designation) || 'N/A').trim(),
                    month: monthValue,
                    year: yearValue,
                    basicPay: parseNum(getRowVal(fieldMappings.basicPay)),
                    hra: parseNum(getRowVal(fieldMappings.hra)),
                    deductionsPFTax: parseNum(getRowVal(fieldMappings.deductionsPFTax)),
                    netSalary: parseNum(getRowVal(fieldMappings.netSalary)),
                    uploadedBy: req.user._id
                };

                // Try to find employee to get department and check vacation eligibility
                const employeeRecord = await Employee.findOne({ emailId: slipData.emailId }).lean();
                if (employeeRecord) {
                    slipData.department = employeeRecord.department || '';
                    const period = getPayrollPeriod(monthValue, yearValue);
                    if (period) {
                        const monthEndInclusive = new Date(period.end);
                        monthEndInclusive.setHours(23, 59, 59, 999);
                        const [attendanceRecords, leaveRequests] = await Promise.all([
                            Attendance.find({
                                employee: employeeRecord._id,
                                date: { $gte: period.start, $lte: monthEndInclusive },
                            }).lean(),
                            LeaveRequest.find({
                                status: { $in: ['Approved', 'HOD Approved'] },
                                $or: [
                                    { startDate: { $lte: monthEndInclusive }, endDate: { $gte: period.start } },
                                    { travellingDate: { $lte: monthEndInclusive }, endDate: { $gte: period.start } },
                                ],
                            })
                                .populate('employee', 'employeeId username emailId')
                                .lean(),
                        ]);
                        const eligibility = isSalarySlipEligibleForMonth({
                            employee: employeeRecord,
                            month: monthValue,
                            year: yearValue,
                            attendanceRecords,
                            leaveRequests,
                        });
                        if (!eligibility.eligible) {
                            errors.push({
                                row,
                                error: `${slipData.employeeName}: ${eligibility.reason || FULL_MONTH_LEAVE_REASON}`,
                            });
                            continue;
                        }
                    }
                }

                // Clear any legacy keys that might trigger stale unique indexes
                await SalarySlip.findOneAndUpdate(
                    { emailId: slipData.emailId, month: { $regex: new RegExp(`^${slipData.month}$`, 'i') }, year: slipData.year },
                    { $set: slipData, $unset: { employeeId: "" } }, // Unset legacy key to avoid null collisions
                    { upsert: true, new: true, runValidators: true }
                );

                results.push(slipData.emailId);
            } catch (err) {
                errors.push({ row, error: err.message });
            }
        }

        res.json({
            message: `Successfully processed ${results.length} salary slips.`,
            count: results.length,
            errors: errors.length > 0 ? errors : undefined
        });
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
});


// Admin/HR: Get all
router.get('/all', async (req, res) => {
    try {
        const userData = getUserDataFromReq(req);
        if (!userData || !userData.userId) return res.status(401).json({ message: 'Unauthorized' });

        const user = await User.findById(userData.userId).lean();
        if (!user) return res.status(401).json({ message: 'User not found' });

        const role = String(user.role || '').toLowerCase();
        // Only allow Administrative roles + HR
        if (role !== 'admin' && role !== 'hod' && role !== 'hr' && role !== 'viewer' && role !== 'authorize_user') {
            return res.status(403).json({ message: 'Access denied' });
        }

        const { month, year } = req.query;
        const filter = {};
        if (month && month !== 'All' && month !== '') {
            filter.month = { $regex: new RegExp(`^${String(month).trim()}$`, 'i') };
        }
        if (year && year !== 'All' && year !== '') {
            const yearStr = String(year).trim();
            const yearNum = Number(yearStr);
            filter.year = Number.isFinite(yearNum) && String(yearNum) === yearStr
                ? { $in: [yearStr, yearNum] }
                : yearStr;
        }
        const slips = await SalarySlip.find(filter).sort({ createdAt: -1 }).lean();
        if (!slips.length) return res.json([]);

        const [rawEmployees, approvedLeaves] = await Promise.all([
            Employee.find({})
                .select('_id employeeId employeeName emailId employeeStatus vacationStatus doj lastWorkingDay noticePeriodEndDate travellingDate leaveEndDate returnDate firstWorkingDay')
                .lean(),
            LeaveRequest.find({ status: { $in: ['Approved', 'HOD Approved'] } })
                .populate('employee', 'employeeId username emailId')
                .lean(),
        ]);
        const liveEmployees = applyEffectiveVacationStatuses(rawEmployees, approvedLeaves);

        // Group slips by (month, year) so matchSlipsToEmployees resolves each month cleanly
        const buckets = new Map();
        slips.forEach((slip) => {
            const key = `${String(slip.month || '').trim().toLowerCase()}|${String(slip.year || '').trim()}`;
            if (!buckets.has(key)) buckets.set(key, []);
            buckets.get(key).push(slip);
        });

        const matchedBySlipId = new Map();
        buckets.forEach((monthSlips) => {
            const byEmp = matchSlipsToEmployees(monthSlips, liveEmployees);
            byEmp.forEach((matchedSlip, empId) => {
                const emp = liveEmployees.find((e) => String(e._id) === empId);
                if (emp && matchedSlip?._id) {
                    matchedBySlipId.set(String(matchedSlip._id), emp);
                }
            });
        });

        const suspectSlips = [];
        let minStart = null;
        let maxEnd = null;
        const suspectEmpIds = new Set();

        for (const slip of slips) {
            const emp = matchedBySlipId.get(String(slip._id));
            if (!emp || !slip.month || !slip.year) continue;
            const period = getPayrollPeriod(slip.month, slip.year);
            if (!period) continue;
            const elig = isSalarySlipEligibleForMonth({
                employee: emp,
                month: slip.month,
                year: slip.year,
                attendanceRecords: [],
                leaveRequests: approvedLeaves,
            });
            if (!elig.eligible && elig.leaveCoverage === 'full_month') {
                suspectSlips.push({ slip, emp });
                suspectEmpIds.add(emp._id);
                if (!minStart || period.start < minStart) minStart = period.start;
                const endInclusive = new Date(period.end);
                endInclusive.setHours(23, 59, 59, 999);
                if (!maxEnd || endInclusive > maxEnd) maxEnd = endInclusive;
            }
        }

        const excludedSlipIds = new Set();
        if (suspectSlips.length > 0 && minStart && maxEnd) {
            const attendanceRecords = await Attendance.find({
                employee: { $in: Array.from(suspectEmpIds) },
                status: 'Onsite',
                date: { $gte: minStart, $lte: maxEnd },
            }).lean();

            for (const { slip, emp } of suspectSlips) {
                const finalElig = isSalarySlipEligibleForMonth({
                    employee: emp,
                    month: slip.month,
                    year: slip.year,
                    attendanceRecords,
                    leaveRequests: approvedLeaves,
                });
                if (!finalElig.eligible && finalElig.leaveCoverage === 'full_month') {
                    excludedSlipIds.add(String(slip._id));
                }
            }
        }

        const filteredSlips = excludedSlipIds.size
            ? slips.filter((s) => !excludedSlipIds.has(String(s._id)))
            : slips;
        res.json(filteredSlips);
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
});

// Employee: Get mine
router.get('/my-slips', async (req, res) => {
    try {
        const userData = getUserDataFromReq(req);
        if (!userData || (!userData.userId && !userData.emailId)) return res.status(401).json({ message: 'Unauthorized' });
        let userEmail = userData.emailId;
        if (!userEmail && userData.userId) {
            const user = await User.findById(userData.userId);
            if (user) userEmail = user.emailId;
        }
        if (!userEmail) return res.status(400).json({ message: 'No linked email found' });

        const slips = await SalarySlip.find({ emailId: String(userEmail).trim().toLowerCase() }).sort({ year: -1, month: -1 });
        res.json(slips);
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
});

/** Roles allowed to read any salary slip (same set as GET /all). */
const SALARY_SLIP_READ_ROLES = new Set(['admin', 'hod', 'hr', 'viewer', 'authorize_user']);

/**
 * Resolve the employee a slip was generated for, using the same payroll
 * identity as the generator so a payslip can never pick up another employee.
 */
const findEmployeeForSlip = async (slip) => {
    const slipEmail = String(slip?.emailId || '').trim().toLowerCase();
    if (!slipEmail) return null;

    const direct = await Employee.findOne({ emailId: new RegExp(`^${slipEmail}$`, 'i') })
        .select(PAYSLIP_EMPLOYEE_FIELDS)
        .lean();
    if (direct) return direct;

    // Employees without an email get a generated payroll address; match on that.
    const candidates = await Employee.find({
        $or: [{ emailId: { $exists: false } }, { emailId: null }, { emailId: '' }],
    })
        .select(PAYSLIP_EMPLOYEE_FIELDS)
        .lean();
    return candidates.find((emp) => payrollEmailForEmployee(emp) === slipEmail) || null;
};

// Employee information block for a generated payslip (read-only)
router.get('/:id/employee-details', async (req, res) => {
    try {
        const userData = getUserDataFromReq(req);
        if (!userData || (!userData.userId && !userData.emailId)) {
            return res.status(401).json({ message: 'Unauthorized' });
        }
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ message: 'Invalid salary slip id' });
        }

        const slip = await SalarySlip.findById(req.params.id).lean();
        if (!slip) return res.status(404).json({ message: 'Salary slip not found' });

        const user = userData.userId ? await User.findById(userData.userId).lean() : null;
        const role = String(user?.role || userData.role || '').toLowerCase();
        if (!SALARY_SLIP_READ_ROLES.has(role)) {
            // Everyone else may only read their own payslip.
            const userEmail = String(user?.emailId || userData.emailId || '').trim().toLowerCase();
            if (!userEmail || userEmail !== String(slip.emailId || '').trim().toLowerCase()) {
                return res.status(403).json({ message: 'Access denied' });
            }
        }

        const employee = await findEmployeeForSlip(slip);
        res.json(buildPayslipEmployeeDetails(employee, slip));
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
});

// Bulk Delete
router.post('/bulk-delete', requireStrictAdmin, async (req, res) => {
    try {
        const { ids } = req.body;
        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ message: 'No IDs provided' });
        }

        await SalarySlip.deleteMany({ _id: { $in: ids } });
        res.json({ message: `Successfully deleted ${ids.length} salary slips` });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// Update salary slip
router.put('/:id', requireStrictAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const updateData = { ...req.body };

        // Normalize email if provided
        if (updateData.emailId) {
            updateData.emailId = String(updateData.emailId).trim().toLowerCase();
        }

        const updatedSlip = await SalarySlip.findByIdAndUpdate(
            id,
            { $set: updateData },
            { new: true, runValidators: true }
        );

        if (!updatedSlip) {
            return res.status(404).json({ message: 'Salary slip not found' });
        }

        res.json(updatedSlip);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// Delete
router.delete('/:id', requireStrictAdmin, async (req, res) => {
    try {
        await SalarySlip.findByIdAndDelete(req.params.id);
        res.json({ message: 'Salary slip deleted' });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

module.exports = router;
