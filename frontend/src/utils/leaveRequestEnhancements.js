import {
  calculateLeaveBalance,
  calculateLeaveDays,
  roundLeaveNumber,
} from "./leaveCalculator";

const OBJECT_ID_RE = /^[a-fA-F0-9]{24}$/;

export function isValidObjectId(value) {
  return OBJECT_ID_RE.test(String(value || "").trim());
}

/**
 * Resolves the canonical Employee MongoDB `_id` for Team Management profile navigation.
 * Never resolves by employee name alone and never returns a User._id in place of Employee._id.
 */
export function resolveEmployeeProfileId(record, fallbackEmployee = null) {
  const tryEmployeeDoc = (doc) => {
    if (!doc || typeof doc !== "object") return "";
    // Distinguish Employee documents (which have employeeName or doj) from User documents
    const looksLikeEmployeeDoc =
      Object.prototype.hasOwnProperty.call(doc, "doj") ||
      Object.prototype.hasOwnProperty.call(doc, "employeeName");
    if (looksLikeEmployeeDoc && isValidObjectId(doc._id)) {
      return String(doc._id).trim();
    }
    return "";
  };

  if (record && typeof record === "object") {
    const candidates = [
      record.employeeMaster?._id,
      record.employeeRecordId?._id || record.employeeRecordId,
      record.employee?.employeeId?._id || record.employee?.employeeId,
      tryEmployeeDoc(record),
    ];
    for (const candidate of candidates) {
      const id = String(candidate || "").trim();
      if (isValidObjectId(id)) return id;
    }
  }

  return tryEmployeeDoc(fallbackEmployee);
}

/**
 * Builds the existing Team Management individual employee profile route (`/teammanagement_salesleads/:id`),
 * or returns `null` when no unique Employee identifier is available.
 */
export function teamEmployeeProfilePath(record, fallbackEmployee = null) {
  const id = resolveEmployeeProfileId(record, fallbackEmployee);
  return id ? `/teammanagement_salesleads/${id}` : null;
}

/**
 * Resolves an employee master record for a logged-in user or initialEmployeeId.
 * Supports Employee._id, Employee.employeeId code, User.employeeId link, and User emailId.
 */
export function findLoggedInEmployeeRecord(employees, userMe = null, targetId = "") {
  if (!Array.isArray(employees) || employees.length === 0) return null;

  const cleanTarget = String(targetId || "").trim();
  const linkedEmpId = String(
    userMe?.employeeId?._id || userMe?.employeeId || ""
  ).trim();
  const emailLower = String(userMe?.emailId || "").trim().toLowerCase();
  const usernameLower = String(userMe?.username || "").trim().toLowerCase();

  return (
    (linkedEmpId &&
      employees.find((e) => String(e._id) === linkedEmpId)) ||
    (cleanTarget &&
      employees.find(
        (e) =>
          String(e._id) === cleanTarget ||
          String(e.employeeId || "").trim().toLowerCase() === cleanTarget.toLowerCase()
      )) ||
    (emailLower &&
      employees.find(
        (e) => String(e.emailId || "").trim().toLowerCase() === emailLower
      )) ||
    (usernameLower &&
      employees.find(
        (e) => String(e.employeeName || e.name || "").trim().toLowerCase() === usernameLower
      )) ||
    null
  );
}

export function formatDayUnitLabel(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "0 Days";
  const rounded = roundLeaveNumber(num, 2);
  return `${rounded} ${Math.abs(rounded) === 1 ? "Day" : "Days"}`;
}

/**
 * Computes the Leave Request balance preview reusing `calculateLeaveBalance` and `calculateLeaveDays`
 * from `leaveCalculator.js` (no duplicate entitlement or taken-days formula).
 */
export function buildLeaveBalancePreview(
  employee,
  employeeLeaveHistory,
  { startDate = "", endDate = "", fallbackMeBalance = null, fallbackMeEntitlement = null, fallbackMeTaken = null } = {}
) {
  const hasEmployee = Boolean(employee && typeof employee === "object");
  const leaves = Array.isArray(employeeLeaveHistory) ? employeeLeaveHistory : [];

  let availableBalance = null;
  let entitlement = 0;
  let totalTaken = 0;
  let expiredDays = 0;
  let stats = null;

  if (hasEmployee) {
    stats = calculateLeaveBalance(employee, leaves, startDate || new Date());
    availableBalance = roundLeaveNumber(stats.balance, 2);
    entitlement = roundLeaveNumber(stats.entitlement, 2);
    totalTaken = roundLeaveNumber(stats.totalTaken, 2);
    expiredDays = roundLeaveNumber(stats.expiredDays, 2);
  } else if (fallbackMeBalance != null && Number.isFinite(Number(fallbackMeBalance))) {
    availableBalance = roundLeaveNumber(Number(fallbackMeBalance), 2);
    entitlement = fallbackMeEntitlement != null ? roundLeaveNumber(Number(fallbackMeEntitlement), 2) : 0;
    totalTaken = fallbackMeTaken != null ? roundLeaveNumber(Number(fallbackMeTaken), 2) : 0;
  }

  let requestedDays = null;
  if (startDate && endDate) {
    const computed = calculateLeaveDays(startDate, endDate);
    if (computed != null && Number.isFinite(computed) && computed > 0) {
      requestedDays = roundLeaveNumber(computed, 2);
    }
  }

  const remainingBalance =
    availableBalance != null && requestedDays != null
      ? roundLeaveNumber(availableBalance - requestedDays, 2)
      : null;

  return {
    hasBalance: availableBalance != null,
    availableBalance,
    entitlement,
    totalTaken,
    expiredDays,
    requestedDays,
    remainingBalance,
    stats,
  };
}
