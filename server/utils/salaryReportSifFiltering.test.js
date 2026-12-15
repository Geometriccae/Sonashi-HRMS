const test = require("node:test");
const assert = require("node:assert/strict");

const {
  generateSifContent,
  parseSifContent,
  EMPLOYER_BANK_ROUTING_CODE,
} = require("./sifUtils");
const { generateSifPdf, buildSifPdfDataset } = require("./sifPdfGenerator");
const { buildEmployeeSalarySlip } = require("./generateSalarySlips");
const {
  isSalarySlipEligibleForMonth,
  partitionEmployeesByPayrollEligibility,
  ON_VACATION_EXCLUDED_REASON,
} = require("./salarySlipEligibility");

function makeEmp(idx, overrides = {}) {
  const num = String(idx).padStart(3, "0");
  return {
    _id: `emp_${num}`,
    employeeId: `IDMO-${num}`,
    employeeName: `Employee ${num}`,
    department: "SALES",
    designation: "SALES EXECUTIVE",
    employeeStatus: "Active",
    companyCode: "0000000172509",
    sifEmployerId: "0000000172509",
    workPermitNo: `10001000000${num}`,
    salaryDetails: {
      basicSalary: 2000,
      houseRent: 500,
      travelExp: 300,
      other: 200,
      deduction: 0,
      totalSalary: 3000,
      agentCode: "600310101",
      ibanNumber: `AE120330000000000000${num}`,
    },
    ...overrides,
  };
}

test("1. 18 selected employees out of 159 total: 15 included, 3 excluded, unselected never counted as excluded", () => {
  const selected18 = [];
  for (let i = 1; i <= 15; i += 1) {
    selected18.push(makeEmp(i));
  }
  // 2 selected employees missing mandatory bank/person data, 1 on full-period vacation
  selected18.push(makeEmp(16, { workPermitNo: "", salaryDetails: { ...makeEmp(16).salaryDetails, ibanNumber: "" } }));
  selected18.push(makeEmp(17, { salaryDetails: { ...makeEmp(17).salaryDetails, agentCode: "" } }));
  const vacEmp = makeEmp(18, { vacationStatus: "On Vacation" });
  selected18.push(vacEmp);

  const leaveRequests = [
    {
      employeeRecordId: vacEmp._id,
      employeeId: vacEmp.employeeId,
      employeeName: vacEmp.employeeName,
      status: "Approved",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      leaveType: "Vacation",
    },
  ];

  // Other 141 unselected employees from Employee Master exist in DB, NOT passed as excluded
  const sif = generateSifContent({
    employees: selected18,
    employerId: "0000000172509",
    defaultAgentRoutingCode: EMPLOYER_BANK_ROUTING_CODE,
    year: 2026,
    month: 11,
    leaveRequests,
  });

  const parsed = parseSifContent(sif.content);
  assert.equal(sif.edrCount, 15);
  assert.equal(parsed.edrs.length, 15);
  assert.equal(parsed.scr.edrCount, 15);
  assert.equal(
    parsed.scr.totalSalary,
    parsed.edrs.reduce((sum, r) => sum + r.fixedIncome, 0)
  );
  assert.equal(sif.skipped.length, 3);
  assert.ok(
    sif.skipped.some((s) => s.staffId === "IDMO-018" && s.reason === ON_VACATION_EXCLUDED_REASON)
  );

  const pdfData = buildSifPdfDataset({
    employees: selected18,
    year: 2026,
    month: 11,
    skipped: sif.skipped,
    excludedByCompany: 0,
    leaveRequests,
  });

  assert.equal(pdfData.includedCount, 15);
  assert.equal(pdfData.totalExcludedCount, 3);
  assert.equal(pdfData.totalSelectedCount, 18);
  assert.equal(pdfData.edrCount, 15);
  assert.equal(pdfData.totalNetSalary, parsed.scr.totalSalary);

  const pdfBuffer = generateSifPdf({
    employees: selected18,
    employerId: "0000000172509",
    companyName: "Sonashi Test LLC",
    defaultAgentRoutingCode: EMPLOYER_BANK_ROUTING_CODE,
    year: 2026,
    month: 11,
    skipped: sif.skipped,
    excludedByCompany: 0,
    leaveRequests,
  });
  assert.equal(pdfBuffer.slice(0, 5).toString("utf8"), "%PDF-");
  const pdfText = pdfBuffer.toString("latin1");
  assert.ok(pdfText.includes("November 2026"), "PDF header must display Payroll Month November 2026");
  assert.ok(pdfText.includes("Selected: 18 | Included: 15 | Excluded: 3"));
});

test("2. Dynamic counts work for 1, 2, and 133 selected employees with exact SCR reconciliation", () => {
  for (const count of [1, 2, 133]) {
    const batch = Array.from({ length: count }, (_, i) => makeEmp(i + 1));
    const sif = generateSifContent({
      employees: batch,
      employerId: "0000000172509",
      defaultAgentRoutingCode: EMPLOYER_BANK_ROUTING_CODE,
      year: 2026,
      month: 11,
      isIndividual: count === 1,
    });
    const parsed = parseSifContent(sif.content);
    const pdfData = buildSifPdfDataset({
      employees: batch,
      year: 2026,
      month: 11,
      skipped: sif.skipped,
      excludedByCompany: 0,
    });

    assert.equal(parsed.edrs.length, count);
    assert.equal(parsed.scr.edrCount, count);
    assert.equal(
      parsed.scr.totalSalary,
      parsed.edrs.reduce((sum, r) => sum + r.fixedIncome, 0)
    );
    assert.equal(pdfData.includedCount, count);
    assert.equal(pdfData.totalExcludedCount, 0);
    assert.equal(pdfData.totalSelectedCount, count);
  }
});

test("3. Different payroll months show exact selected Month and Year in PDF", () => {
  const emp = makeEmp(1);
  const febPdf = generateSifPdf({
    employees: [emp],
    employerId: "0000000172509",
    defaultAgentRoutingCode: EMPLOYER_BANK_ROUTING_CODE,
    year: 2026,
    month: 2,
  }).toString("latin1");
  assert.ok(febPdf.includes("February 2026"));

  const novPdf = generateSifPdf({
    employees: [emp],
    employerId: "0000000172509",
    defaultAgentRoutingCode: EMPLOYER_BANK_ROUTING_CODE,
    year: 2026,
    month: 11,
  }).toString("latin1");
  assert.ok(novPdf.includes("November 2026"));
});

test("4. Approved full-period vacation excludes employee from BOTH Salary Slip and SIF EDR (individual & bulk)", () => {
  const empOnVac = makeEmp(10, { vacationStatus: "On Vacation" });
  const empWorking = makeEmp(11);
  const fullNovLeave = [
    {
      employeeRecordId: empOnVac._id,
      employeeId: empOnVac.employeeId,
      employeeName: empOnVac.employeeName,
      status: "Approved",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      leaveType: "Vacation",
    },
  ];

  // Individual eligibility check
  const eligVac = isSalarySlipEligibleForMonth({
    employee: empOnVac,
    month: "November",
    year: 2026,
    leaveRequests: fullNovLeave,
  });
  assert.equal(eligVac.eligible, false);

  // Salary Slip generation skips full-period vacation employee
  const slipVac = buildEmployeeSalarySlip({
    employee: empOnVac,
    month: "November",
    year: 2026,
    leaveRequests: fullNovLeave,
  });
  assert.equal(slipVac.skipped, true);

  // Bulk SIF skips empOnVac, generates EDR only for empWorking
  const bulkSif = generateSifContent({
    employees: [empOnVac, empWorking],
    employerId: "0000000172509",
    defaultAgentRoutingCode: EMPLOYER_BANK_ROUTING_CODE,
    year: 2026,
    month: 11,
    leaveRequests: fullNovLeave,
  });
  const parsedBulk = parseSifContent(bulkSif.content);
  assert.equal(parsedBulk.edrs.length, 1);
  assert.equal(parsedBulk.edrs[0].empId, empWorking.workPermitNo.padStart(14, "0"));
  assert.equal(parsedBulk.scr.edrCount, 1);
  assert.equal(parsedBulk.scr.totalSalary, 3000);
  assert.equal(bulkSif.skipped.length, 1);
  assert.equal(bulkSif.skipped[0].reason, ON_VACATION_EXCLUDED_REASON);

  // Individual SIF for empOnVac must also refuse EDR generation with exact reason
  const indivSif = generateSifContent({
    employees: [empOnVac],
    employerId: "0000000172509",
    defaultAgentRoutingCode: EMPLOYER_BANK_ROUTING_CODE,
    year: 2026,
    month: 11,
    isIndividual: true,
    leaveRequests: fullNovLeave,
  });
  assert.ok(indivSif.error);
  assert.equal(indivSif.error, ON_VACATION_EXCLUDED_REASON);
  assert.equal(indivSif.edrRecords, undefined);

  // Shared partition helper matches
  const partitioned = partitionEmployeesByPayrollEligibility({
    employees: [empOnVac, empWorking],
    month: 11,
    year: 2026,
    leaveRequests: fullNovLeave,
  });
  assert.equal(partitioned.eligibleEmployees.length, 1);
  assert.equal(partitioned.excludedEmployees.length, 1);
  assert.equal(partitioned.excludedEmployees[0].reason, ON_VACATION_EXCLUDED_REASON);
});

test("5. Partial-month leave retains existing payroll treatment and appears in Salary Slip & SIF", () => {
  const empPartial = makeEmp(20);
  const partialLeave = [
    {
      employeeRecordId: empPartial._id,
      employeeId: empPartial.employeeId,
      employeeName: empPartial.employeeName,
      status: "Approved",
      startDate: "2026-11-10",
      endDate: "2026-11-14", // 5 days out of 30
      leaveType: "Personal Leave",
    },
  ];

  const slipRes = buildEmployeeSalarySlip({
    employee: empPartial,
    month: "November",
    year: 2026,
    leaveRequests: partialLeave,
  });
  assert.equal(slipRes.skipped, false);
  assert.equal(slipRes.slipData.payableDays, 25);
  assert.equal(slipRes.slipData.netSalary, 2500);

  const sifRes = generateSifContent({
    employees: [{ ...empPartial, customTransferAmount: slipRes.slipData.netSalary }],
    employerId: "0000000172509",
    defaultAgentRoutingCode: EMPLOYER_BANK_ROUTING_CODE,
    year: 2026,
    month: 11,
    leaveRequests: partialLeave,
  });
  const parsed = parseSifContent(sifRes.content);
  assert.equal(parsed.edrs.length, 1);
  assert.equal(parsed.edrs[0].fixedIncome, 2500);
  assert.equal(parsed.scr.edrCount, 1);
  assert.equal(parsed.scr.totalSalary, 2500);
});
