import {
  dateKey,
  earlierDay,
  getEmploymentWindow,
  getPayrollPeriod,
  laterDay,
  leaveMatchesEmployee,
  toDayStart,
} from "./payrollPayableDays";

const APPROVED_LEAVE_STATUSES = new Set(["Approved", "HOD Approved"]);
const ACTIVE_VACATION_STATUSES = new Set(["On Vacation", "Vacation Pending"]);

const resolveEffectiveTripSpan = (rawStart, rawEnd, rawReturn, fallbackEnd = null) => {
  const start = toDayStart(rawStart);
  let end = toDayStart(rawEnd) || fallbackEnd;
  const ret = toDayStart(rawReturn);
  if (ret && start && ret >= start && (!end || ret < end)) {
    end = ret;
  }
  return start && end && end >= start ? { start, end } : null;
};

/**
 * Determine whether an employee is excluded from salary processing/listings
 * because they are on active approved vacation:
 * - When a specific month & year are given: excluded iff approved vacation covers
 *   their entire employment window for that month (so future/ended trips still pass).
 * - When month or year is "All": excluded if currently On Vacation on `today`.
 */
export function isEmployeeExcludedByVacation(
  employee,
  { leaveRequests = [], month = "All", year = "All", today = new Date() } = {}
) {
  if (!employee) return false;
  const todayDay = toDayStart(today) || toDayStart(new Date());

  const hasSpecificMonth =
    month &&
    String(month).trim() !== "" &&
    String(month).trim().toLowerCase() !== "all";
  const resolvedYear =
    year &&
    String(year).trim() !== "" &&
    String(year).trim().toLowerCase() !== "all"
      ? year
      : todayDay.getFullYear();

  if (hasSpecificMonth) {
    const period = getPayrollPeriod(month, resolvedYear);
    if (!period) return false;
    const window = getEmploymentWindow(employee, period.start, period.end);
    if (!window) return false;

    const coveredDays = new Set();
    const markSpan = (start, end) => {
      const s = laterDay(window.start, start);
      const e = earlierDay(window.end, end);
      if (!s || !e || e < s) return;
      const cursor = new Date(s);
      while (cursor <= e) {
        coveredDays.add(dateKey(cursor));
        cursor.setDate(cursor.getDate() + 1);
      }
    };

    (leaveRequests || []).forEach((leave) => {
      if (!APPROVED_LEAVE_STATUSES.has(leave?.status)) return;
      if (!leaveMatchesEmployee(leave, employee)) return;
      const span = resolveEffectiveTripSpan(
        leave.travellingDate || leave.startDate,
        leave.endDate,
        leave.returnDate || leave.firstWorkingDay
      );
      if (span) markSpan(span.start, span.end);
    });

    if (ACTIVE_VACATION_STATUSES.has(employee?.vacationStatus)) {
      const isOnVacation = employee.vacationStatus === "On Vacation";
      const span = resolveEffectiveTripSpan(
        employee.travellingDate,
        employee.leaveEndDate,
        employee.returnDate || employee.firstWorkingDay,
        isOnVacation ? window.end : null
      );
      if (span) {
        markSpan(span.start, span.end);
      } else if (
        isOnVacation &&
        !employee.travellingDate &&
        !employee.leaveEndDate &&
        todayDay >= window.start &&
        todayDay <= window.end
      ) {
        markSpan(window.start, window.end);
      }
    }

    const cursor = new Date(window.start);
    let totalDays = 0;
    let uncovered = 0;
    while (cursor <= window.end) {
      totalDays += 1;
      if (!coveredDays.has(dateKey(cursor))) uncovered += 1;
      cursor.setDate(cursor.getDate() + 1);
    }
    return totalDays > 0 && uncovered === 0;
  }

  // No specific month ("All periods"): exclude employees currently On Vacation today.
  if (employee.vacationStatus === "On Vacation") {
    const end = toDayStart(
      employee.returnDate || employee.firstWorkingDay || employee.leaveEndDate
    );
    if (end && end < todayDay) return false;
    return true;
  }

  if (employee.vacationStatus === "Vacation Approved" || employee.vacationStatus === "Onsite") {
    const ret = toDayStart(employee.returnDate || employee.firstWorkingDay);
    if (ret && ret <= todayDay && employee.vacationStatusSource === "manual") {
      return false;
    }
  }

  return (leaveRequests || []).some((leave) => {
    if (!APPROVED_LEAVE_STATUSES.has(leave?.status)) return false;
    if (!leaveMatchesEmployee(leave, employee)) return false;
    const span = resolveEffectiveTripSpan(
      leave.travellingDate || leave.startDate,
      leave.endDate,
      leave.returnDate || leave.firstWorkingDay
    );
    return Boolean(span && todayDay >= span.start && todayDay <= span.end);
  });
}
