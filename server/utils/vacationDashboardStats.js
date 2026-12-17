/**
 * Fast dashboard / annual-vacation aggregates and paginated tab rows.
 * Categories use the shared effective vacationStatus (manual overrides honored;
 * leave-sourced rows stay date-driven). Returned Back counts Vacation Approved.
 */

const Employee = require('../models/Employee');
const LeaveRequest = require('../models/LeaveRequest');
const {
  WORKING_EMPLOYEE_STATUSES,
  NON_WORKING_EMPLOYEE_STATUSES,
  workingStatusFilter,
  nonWorkingStatusFilter,
  isWorkingEmployeeStatus,
  isNonWorkingEmployeeStatus,
} = require('./employeeStatus');
const {
  getListCache,
  setListCache,
  getApprovedLeavesCache,
  setApprovedLeavesCache,
} = require('./employeeListCache');
const {
  applyEffectiveVacationStatuses,
  statusFromLeaveDates,
  employeeTripDatesApplyToLeave,
} = require('./vacationStatusFromDates');

const APPROVED_LEAVE_STATUSES = ['Approved', 'HOD Approved'];
const APPROVED_LEAVE_SELECT =
  'employee employeeRecordId employeeId employeeName leaveType startDate endDate leaveDays status travellingDate lastWorkingDay returnDate firstWorkingDay department adminApprovedAt hodApprovedAt createdAt updatedAt';
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Same inclusive calendar convention as Leave Management / leaveCalculator:
 * END − START; same calendar day counts as 1.
 */
function calculateLeaveDays(startDate, endDate, leaveDaysOverride = null) {
  if (leaveDaysOverride != null && leaveDaysOverride !== '') {
    const stored = Number(leaveDaysOverride);
    if (Number.isFinite(stored) && stored >= 0) return stored;
  }
  const s = toDayStart(startDate);
  const e = toDayStart(endDate);
  if (!s || !e) return null;
  const days = Math.round((e.getTime() - s.getTime()) / MS_PER_DAY);
  if (days < 0) return null;
  return days === 0 ? 1 : days;
}

/** Countdown to expected return: END − START from today, never negative. */
function remainingVacationDays(expectedReturn, now = new Date()) {
  const s = toDayStart(now);
  const e = toDayStart(expectedReturn);
  if (!s || !e) return null;
  return Math.max(0, Math.round((e.getTime() - s.getTime()) / MS_PER_DAY));
}

function approvedVacationDays(leave, dates) {
  // Prefer stored approved leaveDays; otherwise use the same trip dates shown in the table.
  if (leave?.leaveDays != null && leave.leaveDays !== '') {
    const stored = Number(leave.leaveDays);
    if (Number.isFinite(stored) && stored >= 0) return stored;
  }
  const start =
    dates?.travellingDate ||
    dates?.startDate ||
    leave?.travellingDate ||
    leave?.startDate ||
    null;
  const end =
    dates?.leaveEndDate || dates?.endDate || leave?.endDate || null;
  return calculateLeaveDays(start, end, null);
}

/** Returned Back Total Days: Last Working Day → First Working Day (END − START). */
function actualVacationDaysTaken(leave, emp) {
  const start = emp?.lastWorkingDay || leave?.lastWorkingDay || null;
  const end = emp?.firstWorkingDay || leave?.firstWorkingDay || null;
  return calculateLeaveDays(start, end, null);
}

function vacationDayColumns(leave, emp, dates, tabKey, now = new Date()) {
  const daysOfVacation = approvedVacationDays(leave, dates);
  if (tabKey === 'onVacation') {
    const expectedReturn = dates?.leaveEndDate || dates?.endDate || leave?.endDate || null;
    return {
      daysOfVacation,
      remainingDays: remainingVacationDays(expectedReturn, now),
      totalDays: null,
    };
  }
  if (tabKey === 'returned') {
    return {
      daysOfVacation: null,
      remainingDays: null,
      totalDays: actualVacationDaysTaken(leave, emp),
    };
  }
  // yetToGo
  return {
    daysOfVacation,
    remainingDays: null,
    totalDays: null,
  };
}

const EMP_LEAN_FIELDS = [
  'employeeId', 'employeeName', 'employeeStatus', 'vacationStatus', 'emailId',
  'role', 'department', 'doj', 'totalYearsExperience',
  'passportExpiryDate', 'visaExpiryDate',
  'travellingDate', 'returnDate', 'firstWorkingDay', 'lastWorkingDay', 'leaveEndDate',
  'vacationStatusSource', 'vacationStatusUpdatedAt',
  'nationality', 'office', 'companyCode', 'createdAt',
].join(' ');

const SUMMARY_TTL_MS = 15000;
let _summaryCache = { data: null, ts: 0 };

function invalidateVacationDashboardStats() {
  _summaryCache = { data: null, ts: 0 };
}

function toDayStart(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : new Date(value.getFullYear(), value.getMonth(), value.getDate());
  }
  const str = String(value).trim();
  const ymd = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (ymd) {
    return new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]));
  }
  const dmy = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (dmy) {
    return new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
  }
  const dt = new Date(str);
  if (Number.isNaN(dt.getTime())) return null;
  return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
}

function getTabDefaultSortField(tab) {
  if (tab === 'yetToGo') return 'travellingDate';
  if (tab === 'onVacation') return 'lastWorkingDay';
  if (tab === 'returned') return 'firstWorkingDay';
  return 'travellingDate';
}

function getItemSortDate(item, field, tab) {
  if (!item) return null;
  if (field === 'travellingDate') return item.travellingDate || item.startDate || null;
  if (field === 'lastWorkingDay') return item.lastWorkingDay || null;
  if (field === 'firstWorkingDay') return item.firstWorkingDay || item.returnDate || null;
  if (tab === 'yetToGo') return item.travellingDate || item.startDate || null;
  if (tab === 'onVacation') return item.lastWorkingDay || null;
  if (tab === 'returned') return item.firstWorkingDay || item.returnDate || null;
  return item[field] || null;
}

function sortVacationTabRows(rows, tab, options = {}) {
  const list = [...(rows || [])];
  const defaultField = getTabDefaultSortField(tab);
  const sortField = options.sortField ? String(options.sortField).trim() : defaultField;
  const sortOrder = String(options.sortOrder || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc';
  const mult = sortOrder === 'desc' ? -1 : 1;

  list.sort((a, b) => {
    const isDateField = [
      'travellingDate',
      'lastWorkingDay',
      'firstWorkingDay',
      'leaveEndDate',
      'returnDate',
      'doj',
      'startDate',
      'endDate',
    ].includes(sortField);

    if (isDateField) {
      const dateA = getItemSortDate(a, sortField, tab);
      const dateB = getItemSortDate(b, sortField, tab);
      const timeA = toDayStart(dateA)?.getTime() ?? null;
      const timeB = toDayStart(dateB)?.getTime() ?? null;

      if (timeA !== null && timeB !== null) {
        if (timeA !== timeB) return (timeA - timeB) * mult;
        const nameA = String(a.employeeName || a.name || '');
        const nameB = String(b.employeeName || b.name || '');
        const cmp = nameA.localeCompare(nameB);
        if (cmp !== 0) return cmp;
        return String(a._id || a.id || '').localeCompare(String(b._id || b.id || ''));
      }

      // Safe null handling: records with missing or null dates must always be placed at the bottom
      if (timeA !== null && timeB === null) return -1;
      if (timeA === null && timeB !== null) return 1;

      const nameA = String(a.employeeName || a.name || '');
      const nameB = String(b.employeeName || b.name || '');
      return nameA.localeCompare(nameB);
    }

    const valA = a[sortField];
    const valB = b[sortField];
    if (valA == null && valB == null) return 0;
    if (valA == null) return 1;
    if (valB == null) return -1;
    if (typeof valA === 'string' && typeof valB === 'string') {
      const cmp = valA.localeCompare(valB);
      if (cmp !== 0) return cmp * mult;
    } else if (valA < valB) return -1 * mult;
    else if (valA > valB) return 1 * mult;
    return 0;
  });

  return list;
}

function normalizeName(name) {
  return String(name || '').toLowerCase().replace(/[\s_.-]+/g, '').trim();
}

function lastMonthWindow(now = new Date()) {
  const today = toDayStart(now);
  const from = new Date(today);
  from.setMonth(from.getMonth() - 6);
  const todayEnd = new Date(today);
  todayEnd.setHours(23, 59, 59, 999);
  return { today, from, todayEnd };
}

function getVacationReturnDate(emp, leave) {
  const vs = emp?.vacationStatus || 'Onsite';
  const empReturn = emp?.returnDate || emp?.firstWorkingDay || emp?.leaveEndDate;
  // Team Management return date wins over planned leave.endDate (leave days stay unchanged).
  if (vs === 'Vacation Approved' && empReturn) {
    return toDayStart(empReturn);
  }
  return toDayStart(leave?.endDate || empReturn);
}

function isDateWithinLastMonth(value, now = new Date()) {
  const day = toDayStart(value);
  if (!day) return false;
  const { today, from } = lastMonthWindow(now);
  return day >= from && day <= today;
}

/**
 * Returned Back (last 6 months): use leave history end/return dates.
 * Exclude On Vacation / Yet to Go / Onsite. Onsite means an authorized user
 * moved them out of Returned Back — they must leave that category immediately.
 */
function isReturnedBackInLastMonth(emp, leave, now = new Date()) {
  if (!isWorkingEmployeeStatus(emp?.employeeStatus)) return false;
  const vs = emp?.vacationStatus || 'Onsite';
  if (vs === 'On Vacation' || vs === 'Vacation Pending' || vs === 'Onsite') return false;

  const leaveEnd = toDayStart(leave?.endDate);
  const returnDate = getVacationReturnDate(emp, leave);
  if (!isDateWithinLastMonth(returnDate, now)) return false;

  if (vs === 'Vacation Approved') return true;
  if (leaveEnd) {
    const today = toDayStart(now);
    if (today && leaveEnd <= today) return true;
  }
  return false;
}

function filterReturnedBackEmployees(empList, leaveList, now = new Date()) {
  const employees = Array.isArray(empList) ? empList : [];
  const leaves = Array.isArray(leaveList) ? leaveList : [];
  const { today, from } = lastMonthWindow(now);

  return employees.filter((emp) => {
    if (!isWorkingEmployeeStatus(emp?.employeeStatus)) return false;
    const vs = emp?.vacationStatus || 'Onsite';
    if (vs === 'On Vacation' || vs === 'Vacation Pending' || vs === 'Onsite') return false;

    if (vs === 'Vacation Approved') {
      const empReturn = toDayStart(
        emp?.returnDate || emp?.firstWorkingDay || emp?.leaveEndDate
      );
      if (empReturn && isDateWithinLastMonth(empReturn, now)) return true;
    }

    // Approved leaves for this employee that have already ended inside the window
    const endedInWindow = leaves
      .filter((req) => {
        if (!APPROVED_LEAVE_STATUSES.includes(req.status)) return false;
        if (!leaveMatchesEmployee(req, emp, employees)) return false;
        const end = toDayStart(req.endDate);
        if (!end || end > today) return false;
        return end >= from && end <= today;
      })
      .sort((a, b) => toDayStart(b.endDate) - toDayStart(a.endDate));

    const vacationEnded = endedInWindow.filter((r) => r.leaveType === 'Vacation');
    const leave =
      (vacationEnded.length > 0 ? vacationEnded[0] : null) ||
      endedInWindow[0] ||
      findLeaveForEmployee(emp, leaves, employees, 'returned');

    return isReturnedBackInLastMonth(emp, leave, now);
  });
}

async function loadApprovedLeaves() {
  const cached = getApprovedLeavesCache();
  if (cached) return cached;
  const rows = await LeaveRequest.find({
    status: { $in: APPROVED_LEAVE_STATUSES },
  })
    .select(APPROVED_LEAVE_SELECT)
    .lean();
  setApprovedLeavesCache(rows);
  return rows;
}

async function loadEmployeesLean() {
  const cached = getListCache();
  if (cached) return cached;
  const rows = await Employee.find({})
    .select(EMP_LEAN_FIELDS)
    .sort({ createdAt: -1 })
    .lean();
  setListCache(rows);
  return rows;
}

function findLinkedEmployee(req, empList) {
  if (!Array.isArray(empList) || empList.length === 0) return null;

  const recordId = req.employeeRecordId?._id || req.employeeRecordId;
  if (recordId) {
    const byRecord = empList.find((e) => String(e._id) === String(recordId));
    if (byRecord) return byRecord;
  }

  const populated = req.employee;
  if (populated?.employeeId) {
    const byRef = empList.find((e) => String(e._id) === String(populated.employeeId._id || populated.employeeId));
    if (byRef) return byRef;
  }

  const ownerId = populated?._id || populated || req.employee;
  if (ownerId) {
    const byOwner = empList.find((e) => String(e._id) === String(ownerId));
    if (byOwner) return byOwner;
  }

  const code = req.employeeId;
  if (code) {
    const byCode = empList.find((e) => String(e.employeeId) === String(code));
    if (byCode) return byCode;
  }

  // Name fallback: LeaveRequest.employee is often User._id (not in empList)
  const reqName = normalizeName(req.employeeName || populated?.username);
  if (!reqName) return null;
  const exact = empList.find((e) => normalizeName(e.employeeName) === reqName);
  if (exact) return exact;
  return (
    empList.find((e) => {
      const n = normalizeName(e.employeeName);
      return n && (n.includes(reqName) || reqName.includes(n));
    }) || null
  );
}

function getLeaveTravelDate(req, linkedEmployee) {
  const applies = employeeTripDatesApplyToLeave(req, linkedEmployee);
  return toDayStart(
    req?.travellingDate || (applies ? linkedEmployee?.travellingDate : null) || req?.startDate
  );
}

function getEffectiveVacationStatus(req, linkedEmployee, todayValue = new Date()) {
  return statusFromLeaveDates(req, linkedEmployee, todayValue);
}

function leaveMatchesEmployee(req, emp, empList) {
  const empStaff = String(emp.employeeId || '').trim().toLowerCase();
  const reqStaff = String(req.employeeId || '').trim().toLowerCase();
  const isStaff = (value) => /^id[a-z]{2}-\d+/i.test(value);
  if (isStaff(reqStaff) && isStaff(empStaff) && reqStaff !== empStaff) return false;

  const linked = findLinkedEmployee(req, empList);
  if (linked && String(linked._id) === String(emp._id)) return true;

  const recordId = req.employeeRecordId?._id || req.employeeRecordId;
  if (recordId && String(recordId) === String(emp._id)) return true;

  const userEmpId = req.employee?.employeeId?._id || req.employee?.employeeId;
  if (userEmpId && String(userEmpId) === String(emp._id)) return true;

  const ownerId = req.employee?._id || req.employee;
  if (ownerId && String(ownerId) === String(emp._id)) return true;

  if (req.employeeId && String(req.employeeId) === String(emp.employeeId)) return true;

  const reqEmail = String(req.employee?.emailId || '').trim().toLowerCase();
  const empEmail = String(emp.emailId || '').trim().toLowerCase();
  if (reqEmail && empEmail && reqEmail === empEmail) return true;

  const reqName = normalizeName(req.employeeName || req.employee?.username);
  const empName = normalizeName(emp.employeeName);
  return Boolean(reqName && empName && reqName === empName);
}

function findLeaveForEmployee(emp, leaveList, empList, tabKey) {
  const candidates = leaveList.filter(
    (req) => APPROVED_LEAVE_STATUSES.includes(req.status) && leaveMatchesEmployee(req, emp, empList)
  );
  if (candidates.length === 0) return null;
  const vacationLeaves = candidates.filter((req) => req.leaveType === 'Vacation');
  const pool =
    tabKey === 'yetToGo'
      ? candidates
      : vacationLeaves.length > 0
        ? vacationLeaves
        : candidates;
  const today = new Date();
  if (tabKey === 'onVacation') {
    return pool.find((req) => getEffectiveVacationStatus(req, emp, today) === 'On Vacation') || null;
  }
  if (tabKey === 'yetToGo') {
    const upcoming = pool
      .filter((req) => getEffectiveVacationStatus(req, emp, today) === 'Vacation Pending')
      .sort((a, b) => getLeaveTravelDate(a, emp) - getLeaveTravelDate(b, emp));
    return upcoming[0] || null;
  }
  if (tabKey === 'returned') {
    const { today, from } = lastMonthWindow();
    const past = pool
      .filter((req) => {
        const end = toDayStart(req.endDate);
        if (!end || end > today) return false;
        // Prefer leaves that ended in the 6-month window; allow ended leave even if
        // travel date is missing (getEffectiveVacationStatus would return null).
        if (end >= from) return true;
        return getEffectiveVacationStatus(req, emp, today) === 'Vacation Approved';
      })
      .sort((a, b) => toDayStart(b.endDate) - toDayStart(a.endDate));
    return past[0] || null;
  }
  return pool.sort(
    (a, b) => new Date(b.appliedOn || b.createdAt || 0) - new Date(a.appliedOn || a.createdAt || 0)
  )[0];
}

function toExperienceCalendarDate(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const dateOnly = value.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (dateOnly) {
      return new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
    }
  }
  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) return null;
  return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
}

function computeExperienceMonthsFromDoj(doj, asOf = new Date()) {
  const joinDate = toExperienceCalendarDate(doj);
  const refDate = toExperienceCalendarDate(asOf) || toExperienceCalendarDate(new Date());
  if (!joinDate || !refDate) return null;
  if (refDate < joinDate) return 0;
  let years = refDate.getFullYear() - joinDate.getFullYear();
  let months = refDate.getMonth() - joinDate.getMonth();
  let totalMonths = years * 12 + months;
  if (refDate.getDate() < joinDate.getDate()) totalMonths -= 1;
  return Math.max(0, totalMonths);
}

function computeExperienceYears(doj, totalYearsExperience, asOf = new Date()) {
  const months = computeExperienceMonthsFromDoj(doj, asOf);
  if (months != null) return Math.round((months / 12) * 10) / 10;
  if (totalYearsExperience != null && !Number.isNaN(Number(totalYearsExperience))) {
    return Number(totalYearsExperience);
  }
  return null;
}

/** Same as Employee Master: today for working staff; lastWorkingDay when exited. */
function employeeMasterExperienceAsOf(employeeOrFields, now = new Date()) {
  const status = employeeOrFields?.employeeStatus;
  const lwd = employeeOrFields?.lastWorkingDay;
  if (isNonWorkingEmployeeStatus(status) && lwd) return lwd;
  return now;
}

function computeEmployeeMasterExperienceYears(employeeOrFields, now = new Date()) {
  return computeExperienceYears(
    employeeOrFields?.doj,
    employeeOrFields?.totalYearsExperience,
    employeeMasterExperienceAsOf(employeeOrFields, now)
  );
}

function buildYetToGoFromLeaves(empList, leaveList) {
  const safeEmpList = Array.isArray(empList) ? empList : [];
  const safeLeaveList = Array.isArray(leaveList) ? leaveList : [];
  const upcoming = safeLeaveList
    .filter((req) => APPROVED_LEAVE_STATUSES.includes(req.status))
    .filter((req) => {
      const linked = findLinkedEmployee(req, safeEmpList);
      return getEffectiveVacationStatus(req, linked) === 'Vacation Pending';
    })
    .sort((a, b) => {
      const aTravel = getLeaveTravelDate(a, findLinkedEmployee(a, safeEmpList));
      const bTravel = getLeaveTravelDate(b, findLinkedEmployee(b, safeEmpList));
      if (!aTravel && !bTravel) return 0;
      if (!aTravel) return 1;
      if (!bTravel) return -1;
      return aTravel - bTravel;
    });

  const seen = new Set();
  const rows = [];

  const dedupeKeyForLeave = (req) => {
    const linked = findLinkedEmployee(req, safeEmpList);
    if (linked?._id) return String(linked._id);
    if (req.employee?._id) return String(req.employee._id);
    if (req.employee) return String(req.employee);
    const name = normalizeName(req.employeeName || req.employee?.username);
    return name || String(req._id);
  };

  upcoming.forEach((req) => {
    const dedupeKey = dedupeKeyForLeave(req);
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    const linked = findLinkedEmployee(req, safeEmpList);
    if (linked) {
      const dates = tripDisplayDates(linked, req);
      rows.push({
        ...linked,
        _source: 'employee',
        linkedEmployeeId: linked._id,
        linkedLeaveId: req._id,
        travellingDate: dates.travellingDate,
        leaveEndDate: dates.leaveEndDate,
        lastWorkingDay: linked.lastWorkingDay || req.lastWorkingDay || null,
        startDate: dates.startDate,
        endDate: dates.endDate,
        leaveStatus: req.status,
        experienceYears: computeEmployeeMasterExperienceYears(linked),
        vacationStatus: 'Vacation Pending',
        ...vacationDayColumns(req, linked, dates, 'yetToGo'),
      });
    } else {
      const dates = tripDisplayDates(null, req);
      rows.push({
        ...req,
        employeeName: req.employeeName || req.employee?.username || 'Unknown',
        employeeId: req.employeeId || '—',
        department: req.department || '',
        vacationStatus: 'Vacation Pending',
        linkedEmployeeId: null,
        linkedLeaveId: req._id,
        travellingDate: dates.travellingDate,
        leaveEndDate: dates.leaveEndDate,
        startDate: dates.startDate,
        endDate: dates.endDate,
        _source: 'leave',
        experienceYears: null,
        ...vacationDayColumns(req, null, dates, 'yetToGo'),
      });
    }
  });

  safeEmpList
    .filter((e) => Boolean(findLeaveForEmployee(e, safeLeaveList, safeEmpList, 'yetToGo')))
    .forEach((e) => {
      const dedupeKey = String(e._id);
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      const leave = findLeaveForEmployee(e, safeLeaveList, safeEmpList, 'yetToGo');
      const dates = tripDisplayDates(e, leave);
      rows.push({
        ...e,
        _source: 'employee',
        linkedEmployeeId: e._id,
        linkedLeaveId: leave?._id || null,
        travellingDate: dates.travellingDate,
        leaveEndDate: dates.leaveEndDate,
        lastWorkingDay: e.lastWorkingDay || leave?.lastWorkingDay || null,
        startDate: dates.startDate,
        endDate: dates.endDate,
        leaveStatus: leave?.status || null,
        experienceYears: computeEmployeeMasterExperienceYears(e),
        vacationStatus: 'Vacation Pending',
        ...vacationDayColumns(leave, e, dates, 'yetToGo'),
      });
    });

  // Team Management "Yet to go" must appear even when leave travel dates already passed.
  safeEmpList.forEach((e) => {
    if (e?.vacationStatus !== 'Vacation Pending') return;
    if (!isWorkingEmployeeStatus(e.employeeStatus)) return;
    const dedupeKey = String(e._id);
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    const leave = findLeaveForEmployee(e, safeLeaveList, safeEmpList, 'yetToGo');
    const dates = tripDisplayDates(e, leave);
    rows.push({
      ...e,
      _source: 'employee',
      linkedEmployeeId: e._id,
      linkedLeaveId: leave?._id || null,
      travellingDate: dates.travellingDate,
      leaveEndDate: dates.leaveEndDate,
      lastWorkingDay: e.lastWorkingDay || leave?.lastWorkingDay || null,
      startDate: dates.startDate,
      endDate: dates.endDate,
      leaveStatus: leave?.status || null,
      experienceYears: computeEmployeeMasterExperienceYears(e),
      vacationStatus: 'Vacation Pending',
      ...vacationDayColumns(leave, e, dates, 'yetToGo'),
    });
  });

  rows.sort((a, b) => {
    const aStart = toDayStart(a.startDate);
    const bStart = toDayStart(b.startDate);
    if (!aStart && !bStart) return 0;
    if (!aStart) return 1;
    if (!bStart) return -1;
    return aStart - bStart;
  });

  return rows;
}

function tripDisplayDates(emp, leave) {
  if (leave) {
    // Vacation views share Employee Master trip dates after any page saves them.
    // LeaveRequest fills gaps only. Per-leave status derivation is unchanged.
    const travel = emp?.travellingDate || leave.travellingDate || leave.startDate || null;
    const end = emp?.leaveEndDate || leave.endDate || null;
    return {
      travellingDate: travel,
      leaveEndDate: end,
      startDate: travel,
      endDate: end,
    };
  }
  return {
    travellingDate: emp?.travellingDate || null,
    leaveEndDate: emp?.leaveEndDate || null,
    startDate: emp?.travellingDate || null,
    endDate: emp?.leaveEndDate || null,
  };
}

function enrichEmployeeRows(empList, leaveList, tabKey) {
  return empList.map((e) => {
    const leave = findLeaveForEmployee(e, leaveList, empList, tabKey);
    const dates = tripDisplayDates(e, leave);
    return {
      ...e,
      _source: 'employee',
      linkedEmployeeId: e._id,
      linkedLeaveId: leave?._id || null,
      travellingDate: dates.travellingDate,
      leaveEndDate: dates.leaveEndDate,
      lastWorkingDay: e.lastWorkingDay || leave?.lastWorkingDay || null,
      startDate: dates.startDate,
      endDate: dates.endDate,
      // For Returned Back list: show leave end when returnDate was cleared after mark-onsite
      returnDate: e.returnDate || (tabKey === 'returned' ? dates.endDate : e.returnDate) || null,
      experienceYears: computeEmployeeMasterExperienceYears(e),
      ...vacationDayColumns(leave, e, dates, tabKey),
    };
  });
}

function buildYetToGoTabRows(empList, leaveList) {
  const storedPending = (Array.isArray(empList) ? empList : []).filter(
    (e) => isWorkingEmployeeStatus(e.employeeStatus) && e.vacationStatus === 'Vacation Pending'
  );
  const seen = new Set(storedPending.map((e) => String(e._id)));
  const rows = enrichEmployeeRows(storedPending, leaveList, 'yetToGo').map((row) => ({
    ...row,
    vacationStatus: 'Vacation Pending',
  }));

  buildYetToGoFromLeaves(empList, leaveList).forEach((row) => {
    if (!isWorkingEmployeeStatus(row.employeeStatus) && row._source !== 'leave') return;
    if (row.vacationStatus === 'On Vacation' || row.vacationStatus === 'Vacation Approved') return;
    const id = String(row._id || row.linkedEmployeeId || '');
    if (id && seen.has(id)) return;
    if (id) seen.add(id);
    rows.push(row);
  });
  return rows;
}

function buildReturnedTabRows(empList, leaveList, now = new Date()) {
  const fromHistory = filterReturnedBackEmployees(empList, leaveList, now);
  const seen = new Set(fromHistory.map((e) => String(e._id)));
  const extraStored = (Array.isArray(empList) ? empList : []).filter((e) => {
    if (!isWorkingEmployeeStatus(e.employeeStatus)) return false;
    if (e.vacationStatus !== 'Vacation Approved') return false;
    if (seen.has(String(e._id))) return false;
    const when = toDayStart(e.returnDate || e.firstWorkingDay || e.leaveEndDate);
    return Boolean(when && isDateWithinLastMonth(when, now));
  });
  extraStored.forEach((e) => seen.add(String(e._id)));
  return enrichEmployeeRows([...fromHistory, ...extraStored], leaveList, 'returned');
}

async function buildTabRows(tabKey) {
  const [empList, leaveList] = await Promise.all([loadEmployeesLean(), loadApprovedLeaves()]);
  const resolved = applyEffectiveVacationStatuses(empList, leaveList);
  const working = resolved.filter((e) => isWorkingEmployeeStatus(e.employeeStatus));
  if (tabKey === 'yetToGo') {
    return buildYetToGoTabRows(working, leaveList);
  }
  if (tabKey === 'returned') {
    return buildReturnedTabRows(working, leaveList);
  }
  return enrichEmployeeRows(
    working.filter((e) => e.vacationStatus === 'On Vacation'),
    leaveList,
    'onVacation'
  );
}

function applyRowFilters(rows, query = {}) {
  const search = String(query.search || '').trim().toLowerCase();
  const department = String(query.department || '').trim();
  const role = String(query.role || '').trim();
  const office = String(query.office || '').trim();
  const country = String(query.country || '').trim();
  const dojFrom = query.dojFrom ? new Date(query.dojFrom) : null;
  const dojTo = query.dojTo ? new Date(query.dojTo) : null;
  const expMin = query.expMin !== '' && query.expMin != null ? Number(query.expMin) : null;
  const expMax = query.expMax !== '' && query.expMax != null ? Number(query.expMax) : null;
  const vacationMonth = String(query.vacationMonth || '').trim();
  const vacationYear = String(query.vacationYear || '').trim();

  return rows.filter((item) => {
    if (search) {
      const haystack = [
        item.employeeName || item.name || '',
        item.employeeId || '',
        item.department || '',
        item.role || '',
        item.office || '',
        item.nationality || '',
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(search)) return false;
    } else if (!isWorkingEmployeeStatus(item.employeeStatus) && item._source !== 'leave') {
      return false;
    }

    if (department && (item.department || '') !== department) return false;
    if (role && (item.role || '') !== role) return false;
    if (office && (item.office || '') !== office) return false;
    if (country && (item.nationality || '') !== country) return false;

    if (dojFrom || dojTo) {
      const doj = item.doj ? new Date(item.doj) : null;
      if (!doj) return false;
      if (dojFrom && !Number.isNaN(dojFrom.getTime()) && doj < dojFrom) return false;
      if (dojTo && !Number.isNaN(dojTo.getTime()) && doj > dojTo) return false;
    }

    const exp = computeEmployeeMasterExperienceYears(item);
    if (expMin != null && !Number.isNaN(expMin) && (exp == null || exp < expMin)) return false;
    if (expMax != null && !Number.isNaN(expMax) && (exp == null || exp > expMax)) return false;

    if (vacationMonth || vacationYear) {
      // Month values are 0-based strings ("0"=Jan) matching Annual Vacations UI.
      const dates = [item.travellingDate, item.startDate, item.lastWorkingDay].filter(Boolean);
      if (dates.length === 0) return false;
      const monthIdx = vacationMonth !== '' ? Number(vacationMonth) : null;
      const yearNum = vacationYear !== ''
        ? Number(vacationYear)
        : (vacationMonth !== '' ? new Date().getFullYear() : null);
      const hit = dates.some((d) => {
        const dt = toDayStart(d);
        if (!dt) return false;
        if (monthIdx != null && !Number.isNaN(monthIdx) && dt.getMonth() !== monthIdx) return false;
        if (yearNum != null && !Number.isNaN(yearNum) && dt.getFullYear() !== yearNum) return false;
        return true;
      });
      if (!hit) return false;
    }

    return true;
  });
}

/**
 * Lightweight counts for Dashboard + Annual Vacations cards.
 * On Vacation / Yet to Go / Returned Back use the same resolved vacationStatus
 * as Team Management (manual overrides stick; leave-sourced stay date-driven).
 */
async function getDashboardSummary({ force = false } = {}) {
  if (!force && _summaryCache.data && Date.now() - _summaryCache.ts < SUMMARY_TTL_MS) {
    return _summaryCache.data;
  }

  const now = new Date();
  const { today } = lastMonthWindow(now);
  const next90 = new Date(today);
  next90.setDate(today.getDate() + 90);
  const next6Months = new Date(today);
  next6Months.setMonth(today.getMonth() + 6);

  const working = workingStatusFilter();

  const [
    totalEmployees,
    activeEmployees,
    inactiveEmployees,
    visaExpiry,
    passportExpiry,
    empList,
    leaveList,
  ] = await Promise.all([
    Employee.countDocuments(),
    Employee.countDocuments(working),
    Employee.countDocuments(nonWorkingStatusFilter()),
    Employee.countDocuments({
      ...working,
      visaExpiryDate: { $gt: today, $lte: next90 },
    }),
    Employee.countDocuments({
      ...working,
      passportExpiryDate: { $gt: today, $lte: next6Months },
    }),
    loadEmployeesLean(),
    loadApprovedLeaves(),
  ]);

  const resolved = applyEffectiveVacationStatuses(empList, leaveList).filter((e) =>
    isWorkingEmployeeStatus(e.employeeStatus)
  );
  const onVacation = resolved.filter((e) => e.vacationStatus === 'On Vacation').length;
  const yetToGo = resolved.filter((e) => e.vacationStatus === 'Vacation Pending').length;
  const returnedBack = buildReturnedTabRows(resolved, leaveList, now).length;
  const onsite = resolved.filter((e) => e.vacationStatus === 'Onsite').length;

  const uniq = (arr) => [...new Set(arr.filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b)));
  const filterOptions = {
    departments: uniq(empList.map((e) => e.department)),
    roles: uniq(empList.map((e) => e.role)),
    offices: uniq(empList.map((e) => e.office)),
    countries: uniq(empList.map((e) => e.nationality)),
  };

  const summary = {
    totalEmployees,
    activeEmployees,
    inactiveEmployees,
    onVacation,
    yetToGo,
    returnedBack,
    onsite,
    /** Alias used by Dashboard card state */
    vacationReturn: returnedBack,
    upcomingVacation: yetToGo,
    visaExpiry,
    passportExpiry,
    totalAssignedProjects: 0,
    filterOptions,
  };

  _summaryCache = { data: summary, ts: Date.now() };
  return summary;
}

async function getVacationTabPage(options = {}) {
  const tab = String(options.tab || '').trim();
  if (!['onVacation', 'yetToGo', 'returned'].includes(tab)) {
    const err = new Error('Invalid tab. Use onVacation, yetToGo, or returned.');
    err.status = 400;
    throw err;
  }

  const page = Math.max(1, parseInt(options.page, 10) || 1);
  const limitRaw = parseInt(options.limit, 10);
  const all = String(options.all || '') === '1' || String(options.all || '').toLowerCase() === 'true';
  const limit = all ? 100000 : Math.min(100, Math.max(1, limitRaw || 20));

  const rawRows = await buildTabRows(tab);
  const filteredRows = applyRowFilters(rawRows, options);
  const rows = sortVacationTabRows(filteredRows, tab, options);
  const total = rows.length;
  if (all) {
    return { employees: rows, total, page: 1, limit: total, totalPages: 1, tab };
  }
  const start = (page - 1) * limit;
  return {
    employees: rows.slice(start, start + limit),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    tab,
  };
}

function getCategorySortSpec(category) {
  if (category === 'visaExpiry') {
    return { visaExpiryDate: 1, employeeName: 1 };
  }
  if (category === 'passportExpiry') {
    return { passportExpiryDate: 1, employeeName: 1 };
  }
  return { createdAt: -1 };
}

/** Dashboard drill-down categories (not vacation tabs). */
async function getDashboardCategoryPage(options = {}) {
  const category = String(options.category || '').trim();
  const page = Math.max(1, parseInt(options.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(options.limit, 10) || 20));
  const search = String(options.search || '').trim();

  const now = new Date();
  const { today } = lastMonthWindow(now);
  const next90 = new Date(today);
  next90.setDate(today.getDate() + 90);
  const next6Months = new Date(today);
  next6Months.setMonth(today.getMonth() + 6);

  let filter = {};
  if (category === 'total') {
    filter = {};
  } else if (category === 'active') {
    filter = workingStatusFilter();
  } else if (category === 'inactive') {
    filter = nonWorkingStatusFilter();
  } else if (category === 'visaExpiry') {
    filter = {
      ...workingStatusFilter(),
      visaExpiryDate: { $gt: today, $lte: next90 },
    };
  } else if (category === 'passportExpiry') {
    filter = {
      ...workingStatusFilter(),
      passportExpiryDate: { $gt: today, $lte: next6Months },
    };
  } else if (category === 'onVacation' || category === 'yetToGo' || category === 'returned') {
    return getVacationTabPage({ ...options, tab: category });
  } else {
    const err = new Error('Invalid category');
    err.status = 400;
    throw err;
  }

  if (search) {
    const regex = new RegExp(search, 'i');
    filter.$and = [
      ...(filter.$and || []),
      {
        $or: [
          { employeeName: regex },
          { employeeId: regex },
          { department: regex },
          { role: regex },
          { emailId: regex },
        ],
      },
    ];
  }

  const [employees, total, leaveList] = await Promise.all([
    Employee.find(filter)
      .select(EMP_LEAN_FIELDS)
      .sort(getCategorySortSpec(category))
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Employee.countDocuments(filter),
    loadApprovedLeaves(),
  ]);

  return {
    employees: applyEffectiveVacationStatuses(employees, leaveList),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    category,
  };
}

module.exports = {
  getDashboardSummary,
  getVacationTabPage,
  getDashboardCategoryPage,
  invalidateVacationDashboardStats,
  filterReturnedBackEmployees,
  buildYetToGoFromLeaves,
  WORKING_EMPLOYEE_STATUSES,
  NON_WORKING_EMPLOYEE_STATUSES,
  sortVacationTabRows,
  getTabDefaultSortField,
  getItemSortDate,
  getCategorySortSpec,
};
