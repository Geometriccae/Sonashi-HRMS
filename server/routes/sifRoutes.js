const express = require("express");
const multer = require("multer");
const XLSX = require("xlsx");
const authMiddleware = require("../middleware/authMiddleware");
const { blockViewerWrites } = require("../middleware/permissionsMiddleware");
const Employee = require("../models/Employee");
const Attendance = require("../models/Attendance");
const LeaveRequest = require("../models/LeaveRequest");
const CompanyDocument = require("../models/CompanyDocument");
const CompanySifSettings = require("../models/CompanySifSettings");
const SalaryImportBatch = require("../models/SalaryImportBatch");
const SalarySlip = require("../models/SalarySlip");
const { generateSifPdf } = require("../utils/sifPdfGenerator");
const {
  parseImportFile,
  buildImportRecords,
  applyBatchToEmployees,
} = require("../utils/sifImportBatchUtils");
const { workingStatusFilter } = require("../utils/employeeStatus");
const {
  generateSifContent,
  parseSifContent,
  digitsOnly,
  cleanAgentCode,
  getAgentCode,
  normalizeEmiratesId,
  validateEmployerId,
  validateAgentCode,
  getBankAccount,
  getFixedIncome,
  getPersonId,
  employeeWithSlipPayable,
  excelHeaders,
  RED_HEADERS,
  employeeToExcelRow,
  normalizeExcelHeader,
  HEADER_ALIASES,
  EMPLOYER_BANK_ROUTING_CODE,
} = require("../utils/sifUtils");
const {
  loadCompanyEmployerMap,
  applyCompanyEmployerMapping,
  normalizeEmployerId,
  isEmployerId,
} = require("../utils/sifCompanyMapping");
const { matchSlipsToEmployees } = require("../utils/sifSalaryReportRows");
const { getPayrollPeriod } = require("../utils/payrollPayableDays");
const { isSalarySlipEligibleForMonth } = require("../utils/salarySlipEligibility");
const { applyEffectiveVacationStatuses } = require("../utils/vacationStatusFromDates");

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

const requireAdminOrHod = (req, res, next) => {
  const role = String(req.user?.role || "").toLowerCase();
  if (role === "admin" || role === "hod") return next();
  return res.status(403).json({ message: "Admin or HOD access required" });
};

async function getOrCreateSettings() {
  let doc = await CompanySifSettings.findOne({ key: "default" });
  if (!doc) {
    doc = await CompanySifSettings.create({
      key: "default",
      defaultAgentRoutingCode: EMPLOYER_BANK_ROUTING_CODE,
    });
    return doc;
  }

  // Ensure SCR employer bank routing is present and not the legacy incorrect value
  let dirty = false;
  const currentRouting = digitsOnly(doc.defaultAgentRoutingCode);
  if (!currentRouting || currentRouting.length !== 9 || currentRouting === "740810000") {
    doc.defaultAgentRoutingCode = EMPLOYER_BANK_ROUTING_CODE;
    dirty = true;
  }
  const nextRoutes = Array.from(doc.employerRoutingCodes || []).map((entry) => {
    const code = digitsOnly(entry?.agentRoutingCode);
    if (!code || code.length !== 9 || code === "740810000") {
      dirty = true;
      return {
        employerId: digitsOnly(entry?.employerId) || entry?.employerId,
        agentRoutingCode: EMPLOYER_BANK_ROUTING_CODE,
      };
    }
    return entry;
  });
  if (dirty) {
    doc.employerRoutingCodes = nextRoutes;
    await doc.save();
  }
  return doc;
}

function parseMonthYear(req) {
  const month = Number(req.query.month || req.body?.month);
  const year = Number(req.query.year || req.body?.year);
  if (!month || month < 1 || month > 12) {
    return { error: "Valid month (1–12) is required" };
  }
  if (!year || year < 2000 || year > 2100) {
    return { error: "Valid year is required" };
  }
  return { month, year };
}

function isAllEmployersSelection(value) {
  const raw = String(value || "").trim().toUpperCase();
  return raw === "ALL" || raw === "*";
}

async function loadPeriodEligibilityContext(month, year) {
  const period = getPayrollPeriod(month, year);
  if (!period) return { attendanceRecords: [], leaveRequests: [] };
  const monthEndInclusive = new Date(period.end);
  monthEndInclusive.setHours(23, 59, 59, 999);
  const [attendanceRecords, leaveRequests] = await Promise.all([
    Attendance.find({
      date: { $gte: period.start, $lte: monthEndInclusive },
    }).lean(),
    LeaveRequest.find({
      status: { $in: ["Approved", "HOD Approved"] },
      $or: [
        { startDate: { $lte: monthEndInclusive }, endDate: { $gte: period.start } },
        { travellingDate: { $lte: monthEndInclusive }, endDate: { $gte: period.start } },
      ],
    })
      .populate("employee", "employeeId username emailId")
      .lean(),
  ]);
  return { attendanceRecords, leaveRequests };
}

/**
 * One combined payroll dataset across every employer: same payslip matching
 * and EDR rules as a single-company export, with grand totals for viewing.
 */
async function buildAllCompaniesExport(settings, month, year) {
  const [employees, eligibilityCtx] = await Promise.all([
    loadEmployeesWithSifMappings(),
    loadPeriodEligibilityContext(month, year),
  ]);
  const byEmployer = new Map();
  const unassigned = [];

  employees.forEach((employee) => {
    const employerId = normalizeEmployerId(employee.sifEmployerId);
    if (!isEmployerId(employerId)) {
      unassigned.push({
        staffId: employee.employeeId || "",
        empName: employee.employeeName || "",
        empId: getPersonId(employee),
        companyCode: employee.companyCode || "",
        employerId: employerId || "",
        reason: (employee.sifCompanyMapping?.issues || ["Missing company assignment"]).join("; "),
      });
      return;
    }
    if (!byEmployer.has(employerId)) byEmployer.set(employerId, []);
    byEmployer.get(employerId).push(employee);
  });

  const companyBlocks = [];
  const includedEmployees = [];
  const skipped = [];
  const contentParts = [];
  let totalSalary = 0;
  let edrCount = 0;

  const employerIds = Array.from(byEmployer.keys()).sort();
  for (const employerId of employerIds) {
    let matched = byEmployer.get(employerId) || [];
    matched = await attachPayslipNetSalaries(matched, month, year);
    const routing = resolveExportAgentRouting(settings, employerId);
    const result = generateSifContent({
      employees: matched,
      employerId,
      defaultAgentRoutingCode: routing,
      year,
      month,
      isIndividual: false,
      attendanceRecords: eligibilityCtx.attendanceRecords,
      leaveRequests: eligibilityCtx.leaveRequests,
    });

    if (result.error) {
      skipped.push(...(result.skipped || []).map((row) => ({
        ...row,
        reason: `${row.reason || "Not eligible"} (Employer ID ${employerId})`,
      })));
      continue;
    }

    (result.includedEmployees || []).forEach((emp) => {
      includedEmployees.push({
        ...emp,
        sifEmployerId: employerId,
      });
    });
    skipped.push(...(result.skipped || []).map((row) => ({
      ...row,
      reason: `${row.reason || "Not eligible"} (Employer ID ${employerId})`,
    })));
    contentParts.push(String(result.content || "").replace(/\s+$/g, ""));
    edrCount += result.edrCount || 0;
    totalSalary = Math.round((totalSalary + (Number(result.totalSalary) || 0)) * 100) / 100;
    companyBlocks.push({
      employerId,
      edrCount: result.edrCount || 0,
      totalSalary: result.totalSalary || 0,
      routing: resolveExportAgentRouting(settings, employerId),
      fileRef: result.fileRef,
    });
  }

  if (!edrCount) {
    return {
      error: "No employees found for All-companies SIF export.",
      skipped: [...skipped, ...unassigned],
      includedEmployees: [],
      companyBlocks: [],
      content: "",
      edrCount: 0,
      totalSalary: 0,
    };
  }

  const mm = String(month).padStart(2, "0");
  return {
    error: null,
    content: `${contentParts.join("\r\n")}\r\n`,
    fileName: `SIF_All_Companies_${year}_${mm}.SIF`,
    fileRef: `ALL-${year}${mm}`,
    edrCount,
    totalSalary,
    skipped: [...skipped, ...unassigned],
    includedEmployees,
    companyBlocks,
    companyCount: companyBlocks.length,
    eligibleCount: employees.length,
  };
}

async function loadActiveEmployees() {
  return Employee.find(workingStatusFilter()).lean();
}

/**
 * SIF assignment source of truth: Employee.companyCode resolved through the
 * matching company record's configured Employer ID. This is also used by audit.
 */
async function loadEmployeesWithSifMappings() {
  const [employees, companyEmployerMap, approvedLeaves] = await Promise.all([
    loadActiveEmployees(),
    loadCompanyEmployerMap(),
    LeaveRequest.find({ status: { $in: ["Approved", "HOD Approved"] } })
      .populate("employee", "employeeId username emailId")
      .lean(),
  ]);
  const liveEmployees = applyEffectiveVacationStatuses(employees, approvedLeaves);
  return liveEmployees.map((employee) =>
    applyCompanyEmployerMapping(employee, companyEmployerMap)
  );
}

/**
 * Load employees for a SIF export scoped to one Employer ID.
 * WPS requires one employer per SIF file — do not mix companies.
 */
async function loadEmployeesForEmployerExport(employerId) {
  const employees = await loadEmployeesWithSifMappings();
  const target = normalizeEmployerId(employerId);
  const matched = [];
  const excluded = [];

  employees.forEach((employee) => {
    const mappedEmployerId = normalizeEmployerId(employee.sifEmployerId);
    if (target && mappedEmployerId === target) {
      matched.push(employee);
      return;
    }
    excluded.push({
      staffId: employee.employeeId || "",
      empName: employee.employeeName || "",
      empId: getPersonId(employee),
      companyCode: employee.companyCode || "",
      employerId: mappedEmployerId,
      reason: !mappedEmployerId
        ? (employee.sifCompanyMapping?.issues || ["Missing company assignment"]).join("; ")
        : `Assigned Employer ID ${mappedEmployerId} does not match selected Employer ID ${target}`,
    });
  });

  return { matched, excluded, targetEmployerId: target };
}


async function attachPayslipNetSalaries(employees, monthNum, yearNum) {
  const monthNames = ["January","February","March","April","May","June","July","August","September","October","November","December"];
  const monthName = monthNames[Number(monthNum) - 1];
  if (!monthName || !employees || !employees.length) return employees;

  const slips = await SalarySlip.find({
    month: { $regex: new RegExp(`^${monthName}`, "i") },
    year: { $in: [String(yearNum), Number(yearNum)] },
  }).lean();
  if (!slips.length) return employees;

  // Match across every employee so a placeholder payslip address
  // (noemail+staffcode@...) cannot attach to the wrong person.
  const allEmployees = await Employee.find({})
    .select("_id employeeId employeeName emailId")
    .lean();
  const slipByEmployee = matchSlipsToEmployees(slips, allEmployees);

  return employees.map((emp) =>
    employeeWithSlipPayable(emp, slipByEmployee.get(String(emp._id)))
  );
}

async function loadSingleEmployeeForExport(employeeId, requestedEmployerId) {
  const employees = await loadEmployeesWithSifMappings();
  const targetId = String(employeeId || "").trim();
  const targetLower = targetId.toLowerCase();
  const employee = employees.find(
    (e) =>
      String(e._id) === targetId ||
      String(e.employeeId || "").trim().toLowerCase() === targetLower
  );

  if (!employee) {
    return {
      error: `Employee "${targetId}" not found or not active.`,
      matched: [],
      excluded: [],
      targetEmployerId: "",
    };
  }

  const mappedEmployerId = normalizeEmployerId(employee.sifEmployerId);
  const target = mappedEmployerId || normalizeEmployerId(requestedEmployerId);

  if (!target) {
    return {
      error: (employee.sifCompanyMapping?.issues || ["Missing company assignment"]).join("; "),
      matched: [],
      excluded: [{
        staffId: employee.employeeId || "",
        empName: employee.employeeName || "",
        companyCode: employee.companyCode || "",
        employerId: "",
        reason: (employee.sifCompanyMapping?.issues || ["Missing company assignment"]).join("; "),
      }],
      targetEmployerId: "",
    };
  }

  return { matched: [employee], excluded: [], targetEmployerId: target, employee };
}

function getEmployerRoutingCodes(settings) {
  const routes = new Map();
  (settings?.employerRoutingCodes || []).forEach((entry) => {
    const employerId = digitsOnly(entry?.employerId);
    const agentRoutingCode = digitsOnly(entry?.agentRoutingCode);
    if (employerId.length === 13 && agentRoutingCode.length === 9) {
      routes.set(employerId, agentRoutingCode);
    }
  });
  const defaultEmployer = digitsOnly(settings?.employerId);
  const defaultRouting = digitsOnly(settings?.defaultAgentRoutingCode);
  if (defaultEmployer.length === 13 && defaultRouting.length === 9 && !routes.has(defaultEmployer)) {
    routes.set(defaultEmployer, defaultRouting);
  }
  return routes;
}

function resolveExportAgentRouting(settings, employerId) {
  const companyRouting = getEmployerRoutingCodes(settings).get(digitsOnly(employerId));
  if (companyRouting && companyRouting !== "740810000") return companyRouting;
  const defaultRouting = digitsOnly(settings?.defaultAgentRoutingCode);
  if (defaultRouting.length === 9 && defaultRouting !== "740810000") {
    return defaultRouting;
  }
  // Company employer bank routing for SCR Column C (never employee agent codes)
  return EMPLOYER_BANK_ROUTING_CODE;
}

/** Employer picker data must use the exact same active population and company mapping as export. */
async function employersWithRouting(settings) {
  const employees = await loadEmployeesWithSifMappings();
  const counts = new Map();
  employees.forEach((employee) => {
    const employerId = normalizeEmployerId(employee.sifEmployerId);
    if (isEmployerId(employerId)) {
      counts.set(employerId, (counts.get(employerId) || 0) + 1);
    }
  });
  const routes = getEmployerRoutingCodes(settings);

  const companies = await CompanyDocument.find({
    $or: [{ recordType: "company" }, { recordType: { $exists: false } }],
  })
    .select("particulars docNumber employerId")
    .lean();

  const configured = new Map();
  companies.forEach((company) => {
    const empId = digitsOnly(company.employerId) || digitsOnly(company.docNumber);
    if (empId.length === 13 && !configured.has(empId)) {
      configured.set(empId, {
        particulars: company.particulars || "",
        docNumber: company.docNumber || "",
        employerId: empId,
      });
    }
  });

  const defaultEmpId = digitsOnly(settings?.employerId);
  if (defaultEmpId.length === 13 && !configured.has(defaultEmpId)) {
    configured.set(defaultEmpId, {
      particulars: "Default Employer",
      docNumber: "",
      employerId: defaultEmpId,
    });
  }

  counts.forEach((count, empId) => {
    if (empId.length === 13 && !configured.has(empId)) {
      configured.set(empId, {
        particulars: "",
        docNumber: "",
        employerId: empId,
      });
    }
  });

  return Array.from(configured.entries())
    .map(([employerId, company]) => ({
      employerId,
      companyCode: company.docNumber || "",
      companyName: company.particulars || "",
      employeeCount: counts.get(employerId) || 0,
      agentRoutingCode: routes.get(employerId) || "",
    }))
    .sort((a, b) => b.employeeCount - a.employeeCount || a.employerId.localeCompare(b.employerId));
}

async function applyEdrUpdates(edrs, { updateSalary = true } = {}) {
  const results = { updated: 0, skipped: [], errors: [] };

  const allWithId = await Employee.find({
    $or: [
      { emiratesId: { $exists: true, $nin: [null, ""] } },
      { employeeId: { $exists: true, $nin: [null, ""] } },
    ],
  }).select("_id emiratesId employeeId employeeName salaryDetails");

  const byEmpid = new Map();
  const byStaff = new Map();
  allWithId.forEach((e) => {
    const eid = normalizeEmiratesId(e.emiratesId);
    if (eid) byEmpid.set(eid, e);
    if (e.employeeId) byStaff.set(String(e.employeeId).trim(), e);
  });

  for (const edr of edrs) {
    const empId = normalizeEmiratesId(edr.empId);
    if (!empId && !edr.staffId) {
      results.skipped.push({ empId: edr.empId, reason: "Missing EMPID and StaffID" });
      continue;
    }

    let empDoc = empId ? byEmpid.get(empId) : null;
    if (!empDoc && edr.staffId) {
      empDoc = byStaff.get(String(edr.staffId).trim()) || null;
    }

    if (!empDoc) {
      results.skipped.push({
        empId,
        staffId: edr.staffId || "",
        reason: "No matching employee (EMPID / StaffID)",
      });
      continue;
    }

    try {
      const emp = await Employee.findById(empDoc._id);
      if (!emp) {
        results.skipped.push({ empId, reason: "Employee record not found" });
        continue;
      }

      if (empId) emp.emiratesId = empId;
      if (!emp.salaryDetails) emp.salaryDetails = {};
      if (edr.agentCode) {
        const code = cleanAgentCode(edr.agentCode);
        emp.salaryDetails.bankSortCode = code;
        emp.salaryDetails.agentCode = code;
      }

      const bank = String(edr.bankAccount || "").trim();
      if (bank) {
        if (/^AE/i.test(bank)) {
          emp.salaryDetails.ibanNumber = bank.toUpperCase();
        } else {
          emp.salaryDetails.accountNumber = bank;
          if (!emp.salaryDetails.ibanNumber) {
            emp.salaryDetails.ibanNumber = bank;
          }
        }
      }

      if (updateSalary && edr.fixedIncome != null && !Number.isNaN(Number(edr.fixedIncome))) {
        emp.salaryDetails.totalSalary = Number(edr.fixedIncome);
      }

      if (edr.basic != null) emp.salaryDetails.basicSalary = Number(edr.basic) || 0;
      if (edr.hra != null) emp.salaryDetails.houseRent = Number(edr.hra) || 0;
      if (edr.transport != null) emp.salaryDetails.travelExp = Number(edr.transport) || 0;
      if (edr.other != null) emp.salaryDetails.other = Number(edr.other) || 0;
      if (edr.deduction != null) emp.salaryDetails.deduction = Number(edr.deduction) || 0;

      emp.markModified("salaryDetails");
      await emp.save();
      results.updated += 1;

      // keep maps warm for duplicate rows
      if (empId) byEmpid.set(empId, emp);
      if (emp.employeeId) byStaff.set(String(emp.employeeId).trim(), emp);
    } catch (err) {
      results.errors.push({
        empId,
        employeeId: empDoc.employeeId,
        reason: err.message || "Update failed",
      });
    }
  }

  return results;
}

// ── Settings ───────────────────────────────────────────────────────────────

router.get("/settings", authMiddleware, async (req, res) => {
  try {
    const doc = await getOrCreateSettings();
    res.json({
      employerId: doc.employerId || "",
      defaultAgentRoutingCode: doc.defaultAgentRoutingCode || "",
      employers: await employersWithRouting(doc),
    });
  } catch (err) {
    console.error("SIF settings GET error:", err);
    res.status(500).json({ message: "Failed to load SIF settings" });
  }
});

router.put("/settings", authMiddleware, blockViewerWrites, requireAdminOrHod, async (req, res) => {
  try {
    const employerId = digitsOnly(req.body.employerId);
    // Reject legacy incorrect company SCR routing; keep employer bank code 600310101
    let defaultAgentRoutingCode = digitsOnly(req.body.defaultAgentRoutingCode);
    if (defaultAgentRoutingCode === "740810000") {
      defaultAgentRoutingCode = EMPLOYER_BANK_ROUTING_CODE;
    }
    const companyCode = normalizeEmployerId(req.body.companyCode);

    if (employerId && employerId.length !== 13) {
      return res.status(400).json({ message: "Employer ID must be exactly 13 digits" });
    }
    if (defaultAgentRoutingCode && defaultAgentRoutingCode.length !== 9) {
      return res.status(400).json({ message: "Default agent routing code must be exactly 9 digits" });
    }

    const doc = await getOrCreateSettings();
    if (companyCode) {
      const company = await CompanyDocument.findOne({ recordType: "company", docNumber: companyCode });
      if (!company) return res.status(404).json({ message: "Company configuration not found" });

      const duplicateEmployer = employerId
        ? await CompanyDocument.exists({
            recordType: "company",
            employerId,
            _id: { $ne: company._id },
          })
        : null;
      if (duplicateEmployer) {
        return res.status(409).json({ message: "Employer ID is already configured for another company" });
      }

      const previousEmployerId = digitsOnly(company.employerId);
      company.employerId = employerId;
      await company.save();

      const routes = Array.from(doc.employerRoutingCodes || []).filter((entry) => {
        const routeEmployerId = digitsOnly(entry.employerId);
        return routeEmployerId !== employerId && routeEmployerId !== previousEmployerId;
      });
      if (employerId && defaultAgentRoutingCode) {
        routes.push({ employerId, agentRoutingCode: defaultAgentRoutingCode });
      }
      doc.employerRoutingCodes = routes;
    } else {
      if (req.body.employerId !== undefined) doc.employerId = employerId;
      if (req.body.defaultAgentRoutingCode !== undefined) {
        doc.defaultAgentRoutingCode = defaultAgentRoutingCode;
      }
    }
    await doc.save();

    res.json({
      employerId: doc.employerId || "",
      defaultAgentRoutingCode: doc.defaultAgentRoutingCode || "",
      selectedEmployerId: companyCode ? employerId : (doc.employerId || ""),
      selectedAgentRoutingCode: companyCode ? defaultAgentRoutingCode : (doc.defaultAgentRoutingCode || ""),
      employers: await employersWithRouting(doc),
    });
  } catch (err) {
    console.error("SIF settings PUT error:", err);
    res.status(500).json({ message: "Failed to save SIF settings" });
  }
});

router.delete("/settings/company/:companyCode", authMiddleware, blockViewerWrites, requireAdminOrHod, async (req, res) => {
  try {
    const companyCode = normalizeEmployerId(req.params.companyCode);
    const company = await CompanyDocument.findOne({ recordType: "company", docNumber: companyCode });
    if (!company) return res.status(404).json({ message: "Company configuration not found" });

    const employerId = digitsOnly(company.employerId);
    company.employerId = "";
    await company.save();

    const doc = await getOrCreateSettings();
    if (employerId) {
      doc.employerRoutingCodes = Array.from(doc.employerRoutingCodes || []).filter(
        (entry) => digitsOnly(entry.employerId) !== employerId
      );
      if (digitsOnly(doc.employerId) === employerId) {
        doc.employerId = "";
        doc.defaultAgentRoutingCode = "";
      }
      await doc.save();
    }

    res.json({
      message: "Company SIF configuration deleted successfully",
      employerId: doc.employerId || "",
      defaultAgentRoutingCode: doc.defaultAgentRoutingCode || "",
      employers: await employersWithRouting(doc),
    });
  } catch (err) {
    res.status(500).json({ message: err.message || "Failed to delete Company SIF configuration" });
  }
});

// ── Export SIF ─────────────────────────────────────────────────────────────

router.get("/export/sif", authMiddleware, async (req, res) => {
  try {
    const parsed = parseMonthYear(req);
    if (parsed.error) return res.status(400).json({ message: parsed.error });

    const settings = await getOrCreateSettings();
    const selectedEmployeeId = String(req.query.employeeId || "").trim();
    const isIndividual =
      Boolean(selectedEmployeeId) &&
      selectedEmployeeId.toLowerCase() !== "all" &&
      (req.query.mode === "individual" || req.query.isIndividual === "true" || !req.query.mode || req.query.mode === "single");

    let matched = [];
    let excluded = [];
    let employerId = "";
    const wantsAllEmployers = !isIndividual && isAllEmployersSelection(req.query.employerId);

    if (wantsAllEmployers) {
      const result = await buildAllCompaniesExport(settings, parsed.month, parsed.year);
      if (result.error) {
        return res.status(400).json({
          message: result.error,
          skipped: (result.skipped || []).slice(0, 100),
        });
      }
      const allSkipped = result.skipped || [];
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${result.fileName}"`);
      res.setHeader("X-SIF-Edr-Count", String(result.edrCount));
      res.setHeader("X-SIF-Skipped", String(allSkipped.length));
      res.setHeader("X-SIF-Excluded-Company", "0");
      res.setHeader("X-SIF-Total", String(result.totalSalary));
      res.setHeader("X-SIF-Is-Individual", "false");
      res.setHeader("X-SIF-Is-All-Companies", "true");
      res.setHeader("X-SIF-Company-Count", String(result.companyCount || 0));
      if (allSkipped.length) {
        const compactSummary = allSkipped.slice(0, 10).map((s) => ({
          staffId: s.staffId || "",
          reason: s.reason || "",
        }));
        res.setHeader(
          "X-SIF-Skip-Summary",
          Buffer.from(JSON.stringify(compactSummary)).toString("base64")
        );
      }
      return res.send(result.content);
    }

    if (isIndividual) {
      if (!selectedEmployeeId) {
        return res.status(400).json({
          message: "Employee ID is required for individual SIF export.",
          skipped: [],
        });
      }
      const loadRes = await loadSingleEmployeeForExport(selectedEmployeeId, req.query.employerId);
      if (loadRes.error) {
        return res.status(400).json({
          message: loadRes.error,
          skipped: loadRes.excluded,
        });
      }
      matched = loadRes.matched;
      excluded = loadRes.excluded;
      employerId = loadRes.targetEmployerId;
    } else {
      const selectedEmployerId = digitsOnly(req.query.employerId);
      employerId = selectedEmployerId || digitsOnly(settings.employerId) || "";
      const employerErr = validateEmployerId(employerId);
      if (employerErr) {
        return res.status(400).json({ message: employerErr });
      }

      const loadRes = await loadEmployeesForEmployerExport(employerId);
      matched = loadRes.matched;
      excluded = loadRes.excluded;
      if (matched.length === 0) {
        return res.status(400).json({
          message:
            "No employees found with company code matching the selected Employer ID.",
          skipped: excluded.slice(0, 100),
          excludedByCompany: excluded.length,
        });
      }
    }

    const employerErr = validateEmployerId(employerId);
    if (employerErr) {
      return res.status(400).json({ message: employerErr });
    }

    // SCR Column C must use employer bank routing — never substitute employee agent codes
    const effectiveRoutingCode = resolveExportAgentRouting(settings, employerId);

    matched = await attachPayslipNetSalaries(matched, parsed.month, parsed.year);
    const eligibilityCtx = await loadPeriodEligibilityContext(parsed.month, parsed.year);

    const result = generateSifContent({
      employees: matched,
      employerId,
      defaultAgentRoutingCode: effectiveRoutingCode,
      year: parsed.year,
      month: parsed.month,
      isIndividual,
      attendanceRecords: eligibilityCtx.attendanceRecords,
      leaveRequests: eligibilityCtx.leaveRequests,
    });

    if (result.error) {
      return res.status(400).json({
        message: result.error,
        skipped: result.skipped || [],
        excludedByCompany: excluded.length,
      });
    }

    const allSkipped = result.skipped || [];

    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${result.fileName}"`
    );
    res.setHeader("X-SIF-Edr-Count", String(result.edrCount));
    res.setHeader("X-SIF-Skipped", String(allSkipped.length));
    res.setHeader("X-SIF-Excluded-Company", String(excluded.length));
    res.setHeader("X-SIF-Total", String(result.totalSalary));
    res.setHeader("X-SIF-Is-Individual", isIndividual ? "true" : "false");
    if (isIndividual && matched[0]) {
      res.setHeader("X-SIF-Employee-Id", String(matched[0].employeeId || ""));
      const empAgentHeader = getAgentCode(matched[0]);
      if (empAgentHeader) res.setHeader("X-SIF-Agent-Code", empAgentHeader);
    }
    // Expose skip summary via custom header (JSON) for UI — keep compact to prevent proxy buffer overflow
    if (allSkipped.length) {
      const compactSummary = allSkipped.slice(0, 10).map((s) => ({
        staffId: s.staffId || "",
        reason: s.reason || "",
      }));
      res.setHeader(
        "X-SIF-Skip-Summary",
        Buffer.from(JSON.stringify(compactSummary)).toString("base64")
      );
    }
    res.send(result.content);
  } catch (err) {
    console.error("SIF export error:", err);
    res.status(500).json({ message: "Failed to export SIF file" });
  }
});

// Preview / dry-run export metadata (JSON)

// ── Export Supporting SIF PDF (Section A + Section B) ───────────────────────

router.get("/export/pdf", authMiddleware, async (req, res) => {
  try {
    const parsed = parseMonthYear(req);
    if (parsed.error) return res.status(400).json({ message: parsed.error });

    const settings = await getOrCreateSettings();
    const selectedEmployeeId = String(req.query.employeeId || "").trim();
    const isIndividual =
      Boolean(selectedEmployeeId) &&
      selectedEmployeeId.toLowerCase() !== "all" &&
      (req.query.mode === "individual" || req.query.isIndividual === "true" || !req.query.mode || req.query.mode === "single");

    let matched = [];
    let excluded = [];
    let employerId = "";
    const wantsAllEmployers = !isIndividual && isAllEmployersSelection(req.query.employerId);

    if (wantsAllEmployers) {
      const result = await buildAllCompaniesExport(settings, parsed.month, parsed.year);
      if (result.error) {
        return res.status(400).json({
          message: result.error,
          skipped: (result.skipped || []).slice(0, 100),
        });
      }

      const pdfBuffer = generateSifPdf({
        employees: result.includedEmployees,
        employerId: "ALL",
        companyCode: "ALL",
        companyName: `All companies (${result.companyCount})`,
        defaultAgentRoutingCode: EMPLOYER_BANK_ROUTING_CODE,
        year: parsed.year,
        month: parsed.month,
        isIndividual: false,
        isAllCompanies: true,
        skipped: result.skipped || [],
        excludedByCompany: 0,
        fileRef: result.fileRef,
        fileName: result.fileName,
      });

      const pdfFileName = `SIF_Summary_All_Companies_${parsed.year}_${parsed.month}.pdf`;
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${pdfFileName}"`);
      res.setHeader("X-SIF-Edr-Count", String(result.edrCount));
      res.setHeader("X-SIF-Total", String(result.totalSalary));
      res.setHeader("X-SIF-Is-Individual", "false");
      res.setHeader("X-SIF-Is-All-Companies", "true");
      res.setHeader("X-SIF-Company-Count", String(result.companyCount || 0));
      return res.send(pdfBuffer);
    }

    if (isIndividual) {
      if (!selectedEmployeeId) {
        return res.status(400).json({
          message: "Employee ID is required for individual SIF PDF export.",
          skipped: [],
        });
      }
      const loadRes = await loadSingleEmployeeForExport(
        selectedEmployeeId,
        req.query.employerId
      );
      if (loadRes.error) {
        return res.status(400).json({
          message: loadRes.error,
          skipped: loadRes.excluded,
        });
      }
      matched = loadRes.matched;
      excluded = loadRes.excluded;
      employerId = loadRes.targetEmployerId;
    } else {
      const selectedEmployerId = digitsOnly(req.query.employerId);
      employerId = selectedEmployerId || digitsOnly(settings.employerId) || "";
      const employerErr = validateEmployerId(employerId);
      if (employerErr) {
        return res.status(400).json({ message: employerErr });
      }

      const loadRes = await loadEmployeesForEmployerExport(employerId);
      matched = loadRes.matched;
      excluded = loadRes.excluded;
      if (matched.length === 0) {
        return res.status(400).json({
          message:
            "No employees found with company code matching the selected Employer ID.",
          skipped: excluded.slice(0, 100),
          excludedByCompany: excluded.length,
        });
      }
    }

    const employerErr = validateEmployerId(employerId);
    if (employerErr) {
      return res.status(400).json({ message: employerErr });
    }

    // SCR Column C must use employer bank routing — never substitute employee agent codes
    const effectiveRoutingCode = resolveExportAgentRouting(settings, employerId);

    matched = await attachPayslipNetSalaries(matched, parsed.month, parsed.year);
    const eligibilityCtx = await loadPeriodEligibilityContext(parsed.month, parsed.year);

    const sifResult = generateSifContent({
      employees: matched,
      employerId,
      defaultAgentRoutingCode: effectiveRoutingCode,
      year: parsed.year,
      month: parsed.month,
      isIndividual,
      attendanceRecords: eligibilityCtx.attendanceRecords,
      leaveRequests: eligibilityCtx.leaveRequests,
    });

    const selectedSkipped = sifResult.skipped || [];
    if (sifResult.error && selectedSkipped.length === 0) {
      return res.status(400).json({
        message: sifResult.error,
        skipped: [],
        excludedByCompany: 0,
      });
    }

    let companyName = "";
    let companyCode = "";
    const compDoc = await CompanyDocument.findOne({
      $or: [{ employerId }, { docNumber: employerId }],
    }).lean();
    if (compDoc) {
      companyName = compDoc.particulars || "";
      companyCode = compDoc.docNumber || "";
    } else if (matched[0]) {
      companyName = matched[0].office || "";
      companyCode = matched[0].companyCode || "";
    }

    const pdfBuffer = generateSifPdf({
      employees: matched,
      employerId,
      companyCode,
      companyName,
      defaultAgentRoutingCode: effectiveRoutingCode,
      year: parsed.year,
      month: parsed.month,
      isIndividual,
      skipped: selectedSkipped,
      excludedByCompany: 0,
      fileRef: sifResult.fileRef || "",
      fileName: sifResult.fileName || "",
      attendanceRecords: eligibilityCtx.attendanceRecords,
      leaveRequests: eligibilityCtx.leaveRequests,
    });

    const pdfFileName = isIndividual && matched[0]
      ? `SIF_Summary_${matched[0].employeeId || "Employee"}_${parsed.year}_${parsed.month}.pdf`
      : `SIF_Summary_${employerId || "Company"}_${parsed.year}_${parsed.month}.pdf`;

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${pdfFileName}"`);
    res.setHeader("X-SIF-Edr-Count", String(sifResult.edrCount || 0));
    res.setHeader("X-SIF-Total", String(sifResult.totalSalary || 0));
    res.setHeader("X-SIF-Is-Individual", isIndividual ? "true" : "false");
    res.send(pdfBuffer);
  } catch (err) {
    console.error("SIF PDF export error:", err);
    res.status(500).json({ message: "Failed to export SIF PDF file" });
  }
});

router.get("/export/sif/preview", authMiddleware, async (req, res) => {
  try {
    const parsed = parseMonthYear(req);
    if (parsed.error) return res.status(400).json({ message: parsed.error });

    const settings = await getOrCreateSettings();
    const selectedEmployeeId = String(req.query.employeeId || "").trim();
    const isIndividual =
      Boolean(selectedEmployeeId) &&
      selectedEmployeeId.toLowerCase() !== "all" &&
      (req.query.mode === "individual" || req.query.isIndividual === "true" || !req.query.mode || req.query.mode === "single");

    let matched = [];
    let excluded = [];
    let employerId = "";

    if (isIndividual) {
      if (!selectedEmployeeId) {
        return res.status(400).json({
          message: "Employee ID is required for individual SIF export.",
          skipped: [],
        });
      }
      const loadRes = await loadSingleEmployeeForExport(selectedEmployeeId, req.query.employerId);
      if (loadRes.error) {
        return res.status(400).json({
          message: loadRes.error,
          skipped: loadRes.excluded,
        });
      }
      matched = loadRes.matched;
      excluded = loadRes.excluded;
      employerId = loadRes.targetEmployerId;
    } else {
      const selectedEmployerId = digitsOnly(req.query.employerId);
      employerId =
        selectedEmployerId || digitsOnly(settings.employerId) || "";
      const employerErr = validateEmployerId(employerId);
      if (employerErr) {
        return res.status(400).json({ message: employerErr });
      }
      const loadRes = await loadEmployeesForEmployerExport(employerId);
      matched = loadRes.matched;
      excluded = loadRes.excluded;
    }
    // SCR Column C must use employer bank routing — never substitute employee agent codes
    const effectiveRoutingCode = resolveExportAgentRouting(settings, employerId);

    matched = await attachPayslipNetSalaries(matched, parsed.month, parsed.year);
    const eligibilityCtx = await loadPeriodEligibilityContext(parsed.month, parsed.year);

    const result = generateSifContent({
      employees: matched,
      employerId,
      defaultAgentRoutingCode: effectiveRoutingCode,
      year: parsed.year,
      month: parsed.month,
      isIndividual,
      attendanceRecords: eligibilityCtx.attendanceRecords,
      leaveRequests: eligibilityCtx.leaveRequests,
    });

    res.json({
      employerId: employerId || "",
      isIndividual,
      employeeId: isIndividual && matched[0] ? matched[0].employeeId : undefined,
      employeeName: isIndividual && matched[0] ? matched[0].employeeName : undefined,
      agentCode: isIndividual && matched[0] ? getAgentCode(matched[0]) : undefined,
      edrCount: result.edrCount || 0,
      totalSalary: result.totalSalary || 0,
      skipped: result.skipped || [],
      excludedByCompany: excluded.length,
      matchedCount: matched.length,
      fileName: result.fileName || null,
      error: result.error || null,
    });
  } catch (err) {
    console.error("SIF preview error:", err);
    res.status(500).json({ message: "Failed to preview SIF export" });
  }
});

// ── Import SIF ─────────────────────────────────────────────────────────────

router.post(
  "/import/sif",
  authMiddleware,
  blockViewerWrites,
  requireAdminOrHod,
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "SIF file is required" });
      }

      const text = req.file.buffer.toString("utf8");
      const { edrs, scr } = parseSifContent(text);

      // Preserve routing by employer; never let one imported company's SCR
      // silently become the routing code for every other company.
      if (scr?.employerId) {
        const settings = await getOrCreateSettings();
        const employerId = digitsOnly(scr.employerId);
        const agentRoutingCode = digitsOnly(scr.agentRouting);
        const routes = Array.from(settings.employerRoutingCodes || []);
        const hasRoute = routes.some((entry) => digitsOnly(entry.employerId) === employerId);
        if (!hasRoute && employerId.length === 13 && agentRoutingCode.length === 9) {
          routes.push({ employerId, agentRoutingCode });
          settings.employerRoutingCodes = routes;
        }
        if (!settings.employerId && employerId.length === 13) {
          settings.employerId = scr.employerId;
          if (scr.agentRouting) settings.defaultAgentRoutingCode = scr.agentRouting;
        }
        if (settings.isModified()) await settings.save();
      }

      const results = await applyEdrUpdates(edrs, { updateSalary: true });

      res.json({
        message: `Updated ${results.updated} employee(s)`,
        ...results,
        scr: scr
          ? {
              employerId: scr.employerId,
              edrCount: scr.edrCount,
              totalSalary: scr.totalSalary,
              fileRef: scr.fileRef,
            }
          : null,
      });
    } catch (err) {
      console.error("SIF import error:", err);
      res.status(400).json({ message: err.message || "Failed to import SIF file" });
    }
  }
);

// ── Export Excel ───────────────────────────────────────────────────────────

router.get("/export/excel", authMiddleware, async (req, res) => {
  try {
    const settings = await getOrCreateSettings();
    const selectedEmployerId = digitsOnly(req.query.employerId);
    const excelMonth = Number(req.query.month) || (new Date().getMonth() + 1);
    const excelYear = Number(req.query.year) || new Date().getFullYear();
    const [allMapped, eligibilityCtx] = await Promise.all([
      loadEmployeesWithSifMappings(),
      loadPeriodEligibilityContext(excelMonth, excelYear),
    ]);
    let employees = allMapped;
    if (selectedEmployerId && !isAllEmployersSelection(req.query.employerId)) {
      const { matched } = filterEmployeesForEmployer(employees, selectedEmployerId);
      employees = matched;
    }
    employees = employees.filter((emp) =>
      isSalarySlipEligibleForMonth({
        employee: emp,
        month: excelMonth,
        year: excelYear,
        attendanceRecords: eligibilityCtx.attendanceRecords,
        leaveRequests: eligibilityCtx.leaveRequests,
      }).eligible
    );
    const rows = employees.map((e) => employeeToExcelRow(e));

    const sheetData = [excelHeaders, ...rows.map((r) => excelHeaders.map((h) => r[h]))];
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet(sheetData);

    // Column widths
    ws["!cols"] = excelHeaders.map((h) => ({
      wch: Math.max(12, h.length + 2),
    }));

    XLSX.utils.book_append_sheet(wb, ws, "SIF");

    // Note: community xlsx has limited styling; red headers applied on frontend
    // when using ExcelJS client export. Server file still uses correct column order.
    // Attach meta about which headers are "red" for client consumers.
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

    const month = req.query.month || "";
    const year = req.query.year || "";
    const fileName = `SIF_Employees_${year || "all"}_${month || "all"}.xlsx`;

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("X-SIF-Red-Headers", Array.from(RED_HEADERS).join(","));
    res.send(buf);
  } catch (err) {
    console.error("SIF Excel export error:", err);
    res.status(500).json({ message: "Failed to export Excel" });
  }
});

// JSON rows for frontend ExcelJS red-header export
router.get("/export/excel-data", authMiddleware, async (req, res) => {
  try {
    const settings = await getOrCreateSettings();
    const selectedEmployerId = digitsOnly(req.query.employerId);
    const excelMonth = Number(req.query.month) || (new Date().getMonth() + 1);
    const excelYear = Number(req.query.year) || new Date().getFullYear();
    const [allMapped, eligibilityCtx] = await Promise.all([
      loadEmployeesWithSifMappings(),
      loadPeriodEligibilityContext(excelMonth, excelYear),
    ]);
    let employees = allMapped;
    if (selectedEmployerId && !isAllEmployersSelection(req.query.employerId)) {
      const { matched } = filterEmployeesForEmployer(employees, selectedEmployerId);
      employees = matched;
    }
    employees = employees.filter((emp) =>
      isSalarySlipEligibleForMonth({
        employee: emp,
        month: excelMonth,
        year: excelYear,
        attendanceRecords: eligibilityCtx.attendanceRecords,
        leaveRequests: eligibilityCtx.leaveRequests,
      }).eligible
    );
    const rows = employees.map((e) => employeeToExcelRow(e));
    res.json({
      headers: excelHeaders,
      redHeaders: Array.from(RED_HEADERS),
      rows,
      employerId: selectedEmployerId || settings.employerId || "",
    });
  } catch (err) {
    console.error("SIF excel-data error:", err);
    res.status(500).json({ message: "Failed to load Excel data" });
  }
});

// ── Import Excel ───────────────────────────────────────────────────────────

router.post(
  "/import/excel",
  authMiddleware,
  blockViewerWrites,
  requireAdminOrHod,
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "Excel file is required" });
      }

      const wb = XLSX.read(req.file.buffer, { type: "buffer" });
      const sheetName = wb.SheetNames[0];
      if (!sheetName) {
        return res.status(400).json({ message: "Excel file has no sheets" });
      }
      const sheet = wb.Sheets[sheetName];
      const json = XLSX.utils.sheet_to_json(sheet, { defval: "" });

      if (!json.length) {
        return res.status(400).json({ message: "Excel file has no data rows" });
      }

      const settings = await getOrCreateSettings();
      const employerIdsFromFile = new Set();
      let agentCodeFromFile = "";

      const edrs = json.map((row) => {
        const mapped = {};
        Object.keys(row).forEach((key) => {
          const norm = normalizeExcelHeader(key);
          const canonical = HEADER_ALIASES[norm];
          if (canonical) mapped[canonical] = row[key];
        });

        if (mapped.EMPLOYERID) {
          const eid = digitsOnly(mapped.EMPLOYERID);
          if (eid.length === 13) employerIdsFromFile.add(eid);
        }
        if (mapped.AGENTCODE && !agentCodeFromFile) {
          agentCodeFromFile = digitsOnly(mapped.AGENTCODE);
        }

        return {
          staffId: String(mapped.StaffID || "").trim(),
          empId: normalizeEmiratesId(mapped.EMPID),
          agentCode: cleanAgentCode(mapped.AGENTCODE),
          bankAccount: String(mapped.BANKACCOUNT || "").trim(),
          fixedIncome:
            mapped.TOTA !== "" && mapped.TOTA != null
              ? Number(mapped.TOTA)
              : undefined,
          basic: mapped.BASIC !== "" && mapped.BASIC != null ? Number(mapped.BASIC) : undefined,
          hra: mapped.HRA !== "" && mapped.HRA != null ? Number(mapped.HRA) : undefined,
          transport:
            mapped.TRANSPOR !== "" && mapped.TRANSPOR != null
              ? Number(mapped.TRANSPOR)
              : undefined,
          other:
            mapped.OTHERALLOV !== "" && mapped.OTHERALLOV != null
              ? Number(mapped.OTHERALLOV)
              : undefined,
          deduction:
            mapped.DEDUCTIO !== "" && mapped.DEDUCTIO != null
              ? Number(mapped.DEDUCTIO)
              : undefined,
        };
      });

      // Do not overwrite existing SIF Settings from mixed Excel files.
      // Only fill empty settings when the file has a single unambiguous Employer ID.
      let settingsChanged = false;
      if (!settings.employerId && employerIdsFromFile.size === 1) {
        settings.employerId = [...employerIdsFromFile][0];
        settingsChanged = true;
      }
      if (
        !settings.defaultAgentRoutingCode &&
        agentCodeFromFile &&
        agentCodeFromFile.length === 9
      ) {
        settings.defaultAgentRoutingCode = agentCodeFromFile;
        settingsChanged = true;
      }
      if (settingsChanged) {
        await settings.save();
      }

      const results = await applyEdrUpdates(edrs, { updateSalary: true });
      res.json({
        message: `Updated ${results.updated} employee(s) from Excel`,
        ...results,
      });
    } catch (err) {
      console.error("SIF Excel import error:", err);
      res.status(400).json({ message: err.message || "Failed to import Excel" });
    }
  }
);

// ── Read-only mapping audit (all eligible employees) ───────────────────────

router.get("/audit", authMiddleware, requireAdminOrHod, async (req, res) => {
  try {
    const settings = await getOrCreateSettings();
    const settingsEmployerId = digitsOnly(settings.employerId);
    const employees = await loadEmployeesWithSifMappings();

    const byEmployer = {};
    const rows = [];
    let pass = 0;
    let missingData = 0;
    let mismatch = 0;
    let agentOk = 0;
    let agentMissing = 0;
    let agentInvalid = 0;

    employees.forEach((emp) => {
      const employerId = normalizeEmployerId(emp.sifEmployerId);
      const storedCode = String(emp.companyCode || "").trim();
      const agentRaw = getAgentCode(emp);
      const agentErr = agentRaw ? validateAgentCode(agentRaw) : "AGENTCODE missing";
      const bank = getBankAccount(emp) || "";
      const empid = digitsOnly(emp.workPermitNo);
      const salary = getFixedIncome(emp);

      const issues = [];
      if (!employerId) issues.push("Missing Employer ID / company code");
      else if (employerId.length !== 13) {
        issues.push(`Employer ID / company code must be 13 digits (got ${employerId.length})`);
      }
      if (!empid || empid.length < 14 || empid.length > 15) {
        issues.push("Missing/invalid Person Code");
      }
      if (!bank) issues.push("Missing IBAN / bank account");
      if (agentErr) issues.push(agentErr);
      if (settingsEmployerId && employerId && settingsEmployerId !== employerId) {
        // Multi-company is valid; informational only for review against settings default
        issues.push(
          `Assigned to Employer ID ${employerId} (SIF Settings default is ${settingsEmployerId})`
        );
      }

      const hardMissing =
        !employerId ||
        !empid ||
        empid.length < 14 ||
        empid.length > 15 ||
        !bank;
      const hardMismatch = Boolean(employerId && employerId.length !== 13);

      let validation = "Pass";
      if (hardMissing) validation = "Missing Data";
      else if (hardMismatch) validation = "Mismatch";

      const agentIssue = Boolean(agentErr);
      if (!agentRaw) agentMissing += 1;
      else if (agentErr) agentInvalid += 1;
      else agentOk += 1;

      const key = employerId || "(empty)";
      byEmployer[key] = (byEmployer[key] || 0) + 1;

      rows.push({
        employeeId: emp.employeeId || "",
        employeeName: emp.employeeName || "",
        employeeStatus: emp.employeeStatus || "",
        office: emp.office || "",
        companyCode: storedCode,
        employerId,
        agentCode: agentRaw,
        labourCard: emp.labourCardNumber || "",
        emiratesId: empid,
        iban: bank,
        salary,
        validation,
        issues,
        agentIssue,
      });
    });

    pass = rows.filter((r) => r.validation === "Pass").length;
    missingData = rows.filter((r) => r.validation === "Missing Data").length;
    mismatch = rows.filter((r) => r.validation === "Mismatch").length;

    // Flag for human review: missing/invalid mapping data or agent code problems
    const unresolved = rows.filter(
      (r) => r.validation !== "Pass" || r.agentIssue
    );

    res.json({
      auditedAt: new Date().toISOString(),
      totalEligible: employees.length,
      sifSettings: {
        employerId: settings.employerId || "",
        defaultAgentRoutingCode: settings.defaultAgentRoutingCode || "",
      },
      summary: {
        pass,
        missingData,
        mismatch,
        unresolvedForReview: unresolved.length,
      },
      agentCode: {
        ok9Digits: agentOk,
        missing: agentMissing,
        invalidLength: agentInvalid,
      },
      byEmployerId: byEmployer,
      // Full population for review (may be large)
      employees: rows,
      unresolved: unresolved.map((r) => ({
        employeeId: r.employeeId,
        employeeName: r.employeeName,
        employerId: r.employerId,
        companyCode: r.companyCode,
        agentCode: r.agentCode,
        validation: r.validation,
        issues: r.issues,
      })),
    });
  } catch (err) {
    console.error("SIF audit error:", err);
    res.status(500).json({ message: "Failed to run SIF mapping audit" });
  }
});


// ── Import Salary Report / SIF Batches (Workflow & Staged Approval) ─────────

router.post(
  "/import-batch/upload",
  authMiddleware,
  blockViewerWrites,
  requireAdminOrHod,
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "Excel or SIF file is required" });
      }

      const fileName = req.file.originalname || "salary_import.xlsx";
      const parsedFile = parseImportFile(req.file.buffer, fileName);

      const parsedMonthYear = parseMonthYear(req);
      const month = parsedFile.month || (!parsedMonthYear.error ? parsedMonthYear.month : new Date().getMonth() + 1);
      const year = parsedFile.year || (!parsedMonthYear.error ? parsedMonthYear.year : new Date().getFullYear());
      const employerId = digitsOnly(req.query.employerId || req.body.employerId || parsedFile.employerId || "");

      // Load all employees with authoritative SIF company mapping
      const allEmployees = await loadEmployeesWithSifMappings();

      const { records, summary } = buildImportRecords({
        rawRows: parsedFile.rows,
        existingEmployees: allEmployees,
        targetEmployerId: employerId,
      });

      const batchId = `BATCH-${year}${String(month).padStart(2, "0")}-${Date.now().toString(36).toUpperCase()}`;
      const uploaderName = req.user?.username || req.user?.name || req.user?.role || "Administrator";

      // Save staged batch WITHOUT modifying any Employee database documents
      const batch = await SalaryImportBatch.create({
        batchId,
        fileName,
        fileType: parsedFile.fileType,
        month,
        year,
        employerId,
        companyCode: req.body.companyCode || "",
        uploadedBy: uploaderName,
        uploaderId: req.user?._id || null,
        uploadedAt: new Date(),
        status: "Pending",
        summary,
        records,
        auditLog: [
          {
            action: "Uploaded & Staged for Review",
            performedBy: uploaderName,
            timestamp: new Date(),
            details: `Uploaded ${summary.totalRecords} record(s): ${summary.validCount} valid, ${summary.warningCount} warning(s), ${summary.invalidCount} invalid.`,
          },
        ],
      });

      res.status(201).json({
        message: "File uploaded and staged for review. No database records have been modified.",
        batch,
      });
    } catch (err) {
      console.error("Salary report import staging error:", err);
      res.status(400).json({ message: err.message || "Failed to process uploaded file" });
    }
  }
);

router.get("/import-batch", authMiddleware, requireAdminOrHod, async (req, res) => {
  try {
    const batches = await SalaryImportBatch.find()
      .sort({ createdAt: -1 })
      .select("-records.issues -records.changes")
      .lean();
    res.json(batches);
  } catch (err) {
    console.error("Error loading import batches:", err);
    res.status(500).json({ message: "Failed to load import batches" });
  }
});

router.get("/import-batch/:batchId", authMiddleware, requireAdminOrHod, async (req, res) => {
  try {
    const batch = await SalaryImportBatch.findOne({
      $or: [{ batchId: req.params.batchId }, { _id: req.params.batchId.match(/^[0-9a-fA-F]{24}$/) ? req.params.batchId : null }],
    }).lean();

    if (!batch) {
      return res.status(404).json({ message: "Import batch not found" });
    }
    res.json(batch);
  } catch (err) {
    console.error("Error loading import batch:", err);
    res.status(500).json({ message: "Failed to load import batch" });
  }
});

router.post(
  "/import-batch/:batchId/approve",
  authMiddleware,
  blockViewerWrites,
  requireAdminOrHod,
  async (req, res) => {
    try {
      const batch = await SalaryImportBatch.findOne({
        $or: [{ batchId: req.params.batchId }, { _id: req.params.batchId.match(/^[0-9a-fA-F]{24}$/) ? req.params.batchId : null }],
      });

      if (!batch) {
        return res.status(404).json({ message: "Import batch not found" });
      }

      if (batch.status === "Approved" || batch.status === "Applied") {
        return res.status(400).json({ message: "This import batch has already been approved and applied." });
      }
      if (batch.status === "Rejected") {
        return res.status(400).json({ message: "Cannot approve an import batch that has been rejected." });
      }

      const approverName = req.user?.username || req.user?.name || req.user?.role || "Authorized Approver";
      const { updatedCount, errors } = await applyBatchToEmployees(batch, Employee);

      batch.status = "Approved";
      batch.approvedBy = approverName;
      batch.approverId = req.user?._id || null;
      batch.approvedAt = new Date();
      batch.appliedAt = new Date();
      batch.auditLog.push({
        action: "Authorized Approval",
        performedBy: approverName,
        timestamp: new Date(),
        details: `Approved and applied ${updatedCount} employee salary record(s).${errors.length ? ` Errors: ${errors.join("; ")}` : ""}`,
      });

      await batch.save();

      res.json({
        message: `Successfully approved and applied ${updatedCount} employee record(s).`,
        batch,
        updatedCount,
        errors,
      });
    } catch (err) {
      console.error("Error approving import batch:", err);
      res.status(400).json({ message: err.message || "Failed to approve import batch" });
    }
  }
);

router.post(
  "/import-batch/:batchId/reject",
  authMiddleware,
  blockViewerWrites,
  requireAdminOrHod,
  async (req, res) => {
    try {
      const batch = await SalaryImportBatch.findOne({
        $or: [{ batchId: req.params.batchId }, { _id: req.params.batchId.match(/^[0-9a-fA-F]{24}$/) ? req.params.batchId : null }],
      });

      if (!batch) {
        return res.status(404).json({ message: "Import batch not found" });
      }

      if (batch.status === "Approved" || batch.status === "Applied") {
        return res.status(400).json({ message: "Cannot reject an import batch that has already been approved and applied." });
      }

      const rejectorName = req.user?.username || req.user?.name || req.user?.role || "Authorized Approver";
      const reason = String(req.body.reason || "Rejected by authorized reviewer").trim();

      batch.status = "Rejected";
      batch.rejectedBy = rejectorName;
      batch.rejectedAt = new Date();
      batch.rejectionReason = reason;
      batch.auditLog.push({
        action: "Import Rejected",
        performedBy: rejectorName,
        timestamp: new Date(),
        details: `Rejected with reason: ${reason}. No employee database records were modified.`,
      });

      await batch.save();

      res.json({
        message: "Import batch rejected. No employee records were updated.",
        batch,
      });
    } catch (err) {
      console.error("Error rejecting import batch:", err);
      res.status(400).json({ message: err.message || "Failed to reject import batch" });
    }
  }
);

router.get("/import-batch/:batchId/export-sif", authMiddleware, async (req, res) => {
  try {
    const batch = await SalaryImportBatch.findOne({
      $or: [{ batchId: req.params.batchId }, { _id: req.params.batchId.match(/^[0-9a-fA-F]{24}$/) ? req.params.batchId : null }],
    }).lean();

    if (!batch) {
      return res.status(404).json({ message: "Import batch not found" });
    }

    if (batch.status !== "Approved" && batch.status !== "Applied") {
      return res.status(400).json({
        message: "Cannot export SIF from an unapproved import. Please ensure the batch is approved first.",
      });
    }

    const eligibleRecords = (batch.records || []).filter((r) => r.validationStatus !== "Invalid");
    if (!eligibleRecords.length) {
      return res.status(400).json({ message: "No eligible records found in this approved import batch." });
    }

    const settings = await getOrCreateSettings();
    const employerId = digitsOnly(batch.employerId || settings.employerId || "0000000172509");
    // SCR Column C = employer bank routing; never fall back to an uploaded employee agent code
    const routing = resolveExportAgentRouting(settings, employerId);

    const syntheticEmployees = eligibleRecords.map((r) => ({
      employeeId: r.employeeId,
      employeeName: r.empName,
      emiratesId: r.emiratesId,
      workPermitNo: r.workPermitNo,
      companyCode: r.companyCode,
      office: r.companyCode,
      salaryDetails: {
        basicSalary: r.uploaded.basicSalary,
        houseRent: r.uploaded.houseRent,
        travelExp: r.uploaded.travelExp,
        other: r.uploaded.other,
        deduction: r.uploaded.deduction,
        totalSalary: r.uploaded.totalSalary,
        agentCode: r.uploaded.agentCode,
        bankSortCode: r.uploaded.agentCode,
        ibanNumber: r.uploaded.bankAccount,
        accountNumber: r.uploaded.bankAccount,
      },
    }));

    const result = generateSifContent({
      employees: syntheticEmployees,
      employerId,
      defaultAgentRoutingCode: routing,
      year: batch.year,
      month: batch.month,
      isIndividual: syntheticEmployees.length === 1,
    });

    if (result.error) {
      return res.status(400).json({ message: result.error });
    }

    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${result.fileName}"`);
    res.setHeader("X-SIF-Edr-Count", String(result.edrCount));
    res.setHeader("X-SIF-Total", String(result.totalSalary));
    res.send(result.content);
  } catch (err) {
    console.error("Approved SIF export error:", err);
    res.status(500).json({ message: "Failed to export SIF from approved batch" });
  }
});

router.get("/import-batch/:batchId/export-pdf", authMiddleware, async (req, res) => {
  try {
    const batch = await SalaryImportBatch.findOne({
      $or: [{ batchId: req.params.batchId }, { _id: req.params.batchId.match(/^[0-9a-fA-F]{24}$/) ? req.params.batchId : null }],
    }).lean();

    if (!batch) {
      return res.status(404).json({ message: "Import batch not found" });
    }

    if (batch.status !== "Approved" && batch.status !== "Applied") {
      return res.status(400).json({
        message: "Cannot export PDF from an unapproved import. Please ensure the batch is approved first.",
      });
    }

    const eligibleRecords = (batch.records || []).filter((r) => r.validationStatus !== "Invalid");
    if (!eligibleRecords.length) {
      return res.status(400).json({ message: "No eligible records found in this approved import batch." });
    }

    const settings = await getOrCreateSettings();
    const employerId = digitsOnly(batch.employerId || settings.employerId || "0000000172509");
    // SCR Column C = employer bank routing; never fall back to an uploaded employee agent code
    const routing = resolveExportAgentRouting(settings, employerId);

    const syntheticEmployees = eligibleRecords.map((r) => ({
      employeeId: r.employeeId,
      employeeName: r.empName,
      emiratesId: r.emiratesId,
      workPermitNo: r.workPermitNo,
      department: r.department,
      designation: r.designation,
      companyCode: r.companyCode,
      office: r.companyCode,
      salaryDetails: {
        basicSalary: r.uploaded.basicSalary,
        houseRent: r.uploaded.houseRent,
        travelExp: r.uploaded.travelExp,
        other: r.uploaded.other,
        deduction: r.uploaded.deduction,
        totalSalary: r.uploaded.totalSalary,
        agentCode: r.uploaded.agentCode,
        bankSortCode: r.uploaded.agentCode,
        ibanNumber: r.uploaded.bankAccount,
        accountNumber: r.uploaded.bankAccount,
      },
    }));

    const pdfBuffer = generateSifPdf({
      employees: syntheticEmployees,
      employerId,
      companyCode: batch.companyCode || "",
      companyName: batch.companyCode || "Sonashi General Trading LLC",
      defaultAgentRoutingCode: routing,
      year: batch.year,
      month: batch.month,
      isIndividual: syntheticEmployees.length === 1,
      skipped: (batch.records || []).filter((r) => r.validationStatus === "Invalid").map((r) => ({
        staffId: r.employeeId,
        empName: r.empName,
        empId: r.workPermitNo || r.personCode || r.personId || "",
        reason: (r.issues || []).join("; ") || "Invalid data",
      })),
      fileRef: `BATCH-${batch.batchId}`,
      fileName: `SIF_Approved_${batch.batchId}.pdf`,
    });

    const pdfFileName = `SIF_Approved_${batch.batchId}.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${pdfFileName}"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error("Approved SIF PDF export error:", err);
    res.status(500).json({ message: "Failed to export PDF from approved batch" });
  }
});

module.exports = router;
