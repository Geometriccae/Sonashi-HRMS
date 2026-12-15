/**
 * Salary-slip month eligibility (generation gate only).
 * Does not change how salary amounts are calculated for eligible employees.
 *
 * Rule: if the employee has no Onsite/work attendance in the month AND approved
 * leave covers their entire employment window for that month → not eligible.
 */

const {
  getPayrollPeriod,
  getEmploymentWindow,
  toDayStart,
  dateKey,
  leaveMatchesEmployee,
} = require('./payrollPayableDays');

const APPROVED_LEAVE_STATUSES = new Set(['Approved', 'HOD Approved']);

const laterDay = (a, b) => (!a ? b : !b ? a : a > b ? a : b);
const earlierDay = (a, b) => (!a ? b : !b ? a : a < b ? a : b);

const FULL_MONTH_LEAVE_REASON =
  'Salary slip cannot be generated because the employee was on approved leave for the entire month.';

const ON_VACATION_EXCLUDED_REASON = 'On Vacation – Excluded from Payroll';

const ON_VACATION_STATUSES = new Set(['On Vacation', 'Vacation Pending']);

function leaveMatchesEmployeeForPayroll(leave, employee) {
  return leaveMatchesEmployee(leave, employee);
}

const attendanceEmployeeId = (record) =>
  String(record?.employee?._id || record?.employee || '');

/**
 * @returns {{
 *   eligible: boolean,
 *   reason: string,
 *   attendanceStatus: 'has_work' | 'none' | 'n/a',
 *   leaveCoverage: 'full_month' | 'partial_or_none' | 'n/a',
 * }}
 */
function isSalarySlipEligibleForMonth({
  employee,
  month,
  year,
  attendanceRecords = [],
  leaveRequests = [],
} = {}) {
  const period = getPayrollPeriod(month, year);
  if (!period) {
    return {
      eligible: false,
      reason: 'Invalid payroll month',
      attendanceStatus: 'n/a',
      leaveCoverage: 'n/a',
    };
  }

  const window = getEmploymentWindow(employee, period.start, period.end);
  if (!window) {
    return {
      eligible: false,
      reason: 'Not employed during this month',
      attendanceStatus: 'n/a',
      leaveCoverage: 'n/a',
    };
  }

  const empId = String(employee._id || '');

  // Step 2 – any Onsite / work attendance in the employment window → eligible
  const hasWorkAttendance = (attendanceRecords || []).some((record) => {
    if (attendanceEmployeeId(record) !== empId) return false;
    if (String(record.status || '') !== 'Onsite') return false;
    const day = toDayStart(record.date);
    if (!day) return false;
    return day >= window.start && day <= window.end;
  });

  if (hasWorkAttendance) {
    return {
      eligible: true,
      reason: '',
      attendanceStatus: 'has_work',
      leaveCoverage: 'n/a',
    };
  }

  // Step 3 – approved leave covering every day of the employment window
  const coveredDays = new Set();
  const markSpan = (rawStart, rawEnd) => {
    const start = laterDay(window.start, toDayStart(rawStart));
    const end = earlierDay(window.end, toDayStart(rawEnd));
    if (!start || !end || end < start) return;
    const cursor = new Date(start);
    while (cursor <= end) {
      coveredDays.add(dateKey(cursor));
      cursor.setDate(cursor.getDate() + 1);
    }
  };

  (leaveRequests || []).forEach((leave) => {
    if (!APPROVED_LEAVE_STATUSES.has(leave?.status)) return;
    if (!leaveMatchesEmployeeForPayroll(leave, employee)) return;
    const leaveStart = leave.travellingDate || leave.startDate;
    const leaveReturn = toDayStart(leave.returnDate || leave.firstWorkingDay);
    let leaveEnd = toDayStart(leave.endDate);
    // If an actual return date is recorded within this trip before planned end, trip ended then
    const startDay = toDayStart(leaveStart);
    if (leaveReturn && startDay && leaveReturn >= startDay && (!leaveEnd || leaveReturn < leaveEnd)) {
      leaveEnd = leaveReturn;
    }
    markSpan(leaveStart, leaveEnd);
  });

  // Also honor Employee Master approved / active vacation trip dates
  if (ON_VACATION_STATUSES.has(employee?.vacationStatus)) {
    const isActiveOnVacation = employee?.vacationStatus === 'On Vacation';
    const empStart = employee?.travellingDate ? toDayStart(employee.travellingDate) : null;
    let empEnd = employee?.leaveEndDate ? toDayStart(employee.leaveEndDate) : null;
    const empReturn = toDayStart(employee?.returnDate || employee?.firstWorkingDay);

    if (empStart && empEnd) {
      if (empReturn && empReturn >= empStart && empReturn < empEnd) {
        empEnd = empReturn;
      }
      markSpan(empStart, empEnd);
    } else if (isActiveOnVacation && empStart && !empEnd) {
      // Open-ended active On Vacation (no leaveEndDate recorded yet) covers from travel date until returned
      const openEnd = empReturn && empReturn >= empStart ? empReturn : window.end;
      markSpan(empStart, openEnd);
    } else if (isActiveOnVacation && !empStart && !empEnd) {
      // Manually marked On Vacation without explicit dates covers the active current window
      const todayDay = toDayStart(new Date());
      if (todayDay && todayDay >= window.start && todayDay <= window.end) {
        markSpan(window.start, empReturn && empReturn >= window.start ? empReturn : window.end);
      }
    }
  }

  let totalDays = 0;
  let uncovered = 0;
  const cursor = new Date(window.start);
  while (cursor <= window.end) {
    totalDays += 1;
    if (!coveredDays.has(dateKey(cursor))) uncovered += 1;
    cursor.setDate(cursor.getDate() + 1);
  }

  if (totalDays > 0 && uncovered === 0) {
    return {
      eligible: false,
      reason: FULL_MONTH_LEAVE_REASON,
      attendanceStatus: 'none',
      leaveCoverage: 'full_month',
    };
  }

  // No attendance + not full-month approved leave → preserve existing generation path
  return {
    eligible: true,
    reason: '',
    attendanceStatus: 'none',
    leaveCoverage: 'partial_or_none',
  };
}

/**
 * Shared eligibility filter used by Salary Slip, SIF, and Salary Report PDF modules.
 * Separates selected employees into eligible vs full-period On Vacation excluded records.
 */
function partitionEmployeesByPayrollEligibility({
  employees = [],
  month,
  year,
  attendanceRecords = [],
  leaveRequests = [],
} = {}) {
  const eligibleEmployees = [];
  const excludedEmployees = [];

  (employees || []).forEach((employee) => {
    const eligibility = isSalarySlipEligibleForMonth({
      employee,
      month,
      year,
      attendanceRecords,
      leaveRequests,
    });
    if (!eligibility.eligible) {
      excludedEmployees.push({
        employee,
        reason:
          eligibility.leaveCoverage === 'full_month'
            ? ON_VACATION_EXCLUDED_REASON
            : (eligibility.reason || ON_VACATION_EXCLUDED_REASON),
      });
    } else {
      eligibleEmployees.push(employee);
    }
  });

  return { eligibleEmployees, excludedEmployees };
}

module.exports = {
  isSalarySlipEligibleForMonth,
  leaveMatchesEmployeeForPayroll,
  partitionEmployeesByPayrollEligibility,
  FULL_MONTH_LEAVE_REASON,
  ON_VACATION_EXCLUDED_REASON,
};
