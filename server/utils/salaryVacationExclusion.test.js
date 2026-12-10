const test = require("node:test");
const assert = require("node:assert/strict");

const { buildEmployeeSalarySlip } = require("./generateSalarySlips");
const { generateSifContent, parseSifContent, EMPLOYER_BANK_ROUTING_CODE } = require("./sifUtils");
const { generateSifPdf } = require("./sifPdfGenerator");
const {
  isSalarySlipEligibleForMonth,
  ON_VACATION_EXCLUDED_REASON,
} = require("./salarySlipEligibility");

function makeEmp(overrides = {}) {
  return {
    _id: "emp-001",
    employeeId: "IDMO-001",
    employeeName: "Normal Employee",
    emailId: "normal@sonashi.ae",
    department: "SALES",
    designation: "SALES EXECUTIVE",
    employeeStatus: "Active",
    vacationStatus: "Onsite",
    companyCode: "0000000172509",
    sifEmployerId: "0000000172509",
    workPermitNo: "10001000000111",
    labourCardNumber: "10001000000111",
    doj: "2020-01-01",
    salaryDetails: {
      basicSalary: 2000,
      houseRent: 500,
      travelExp: 300,
      other: 200,
      deduction: 0,
      totalSalary: 3000,
      agentCode: "600310101",
      ibanNumber: "AE120330000000000000111",
    },
    ...overrides,
  };
}

test("1. Zafar Iqbal and other On Vacation employees are excluded during active vacation (full-period & open-ended)", () => {
  const zafar = makeEmp({
    _id: "emp-zafar",
    employeeId: "IDMD-007",
    employeeName: "ZAFAR IQBAL MOHAMMAD AZIZ KHAN",
    emailId: "zafar@sonashi.ae",
    vacationStatus: "On Vacation",
    travellingDate: "2026-05-01",
    leaveEndDate: "2026-12-31",
    workPermitNo: "10001000000007",
    salaryDetails: {
      basicSalary: 4000,
      houseRent: 0,
      travelExp: 0,
      other: 0,
      deduction: 0,
      totalSalary: 4000,
      agentCode: "600310101",
      ibanNumber: "AE120330000000000000007",
    },
  });
  const openEndedVac = makeEmp({
    _id: "emp-vac-open",
    employeeId: "IDMM-166",
    employeeName: "Other On Vacation Employee",
    emailId: "othervac@sonashi.ae",
    vacationStatus: "On Vacation",
    travellingDate: "2026-05-01",
    leaveEndDate: null, // open-ended vacation without leaveEndDate
    workPermitNo: "10001000000166",
    salaryDetails: {
      basicSalary: 2500,
      houseRent: 0,
      travelExp: 0,
      other: 0,
      deduction: 0,
      totalSalary: 2500,
      agentCode: "600310101",
      ibanNumber: "AE120330000000000000166",
    },
  });
  const working = makeEmp();

  // Dec 2026: Zafar Iqbal & openEndedVac excluded from Salary Slip & SIF
  assert.equal(isSalarySlipEligibleForMonth({ employee: zafar, month: "December", year: 2026 }).eligible, false);
  assert.equal(isSalarySlipEligibleForMonth({ employee: openEndedVac, month: "December", year: 2026 }).eligible, false);

  const zafarSlipDec = buildEmployeeSalarySlip({ employee: zafar, month: "December", year: 2026 });
  assert.equal(zafarSlipDec.skipped, true);

  const openSlipDec = buildEmployeeSalarySlip({ employee: openEndedVac, month: "December", year: 2026 });
  assert.equal(openSlipDec.skipped, true);

  const workingSlipDec = buildEmployeeSalarySlip({ employee: working, month: "December", year: 2026 });
  assert.equal(workingSlipDec.skipped, false);
  assert.equal(workingSlipDec.slipData.netSalary, 3000);

  const sif = generateSifContent({
    employees: [zafar, openEndedVac, working],
    employerId: "0000000172509",
    defaultAgentRoutingCode: EMPLOYER_BANK_ROUTING_CODE,
    year: 2026,
    month: 12,
  });
  const parsed = parseSifContent(sif.content);
  assert.equal(parsed.edrs.length, 1);
  assert.equal(parsed.edrs[0].empId, working.workPermitNo);
  assert.equal(parsed.scr.edrCount, 1);
  assert.equal(parsed.scr.totalSalary, 3000);
  assert.equal(sif.skipped.length, 2);
  assert.ok(sif.skipped.every((s) => s.reason === ON_VACATION_EXCLUDED_REASON));
});

test("2. Employees before vacation starts or after vacation ends retain normal salary eligibility", () => {
  const zafar = makeEmp({
    _id: "emp-zafar",
    employeeId: "IDMD-007",
    employeeName: "ZAFAR IQBAL MOHAMMAD AZIZ KHAN",
    vacationStatus: "On Vacation",
    travellingDate: "2026-05-01",
    leaveEndDate: "2026-12-31",
  });

  // April 2026 (before May 1 start) -> eligible
  const aprSlip = buildEmployeeSalarySlip({ employee: zafar, month: "April", year: 2026 });
  assert.equal(aprSlip.skipped, false);
  assert.equal(aprSlip.slipData.netSalary, 3000);

  // January 2027 (after Dec 31 end) -> eligible
  const jan2027Slip = buildEmployeeSalarySlip({ employee: zafar, month: "January", year: 2027 });
  assert.equal(jan2027Slip.skipped, false);
  assert.equal(jan2027Slip.slipData.netSalary, 3000);
});

test("3. SIF PDF uses Person Code header while preserving Person Code values", () => {
  const emp = makeEmp({ workPermitNo: "10016049367660" });
  const pdf = generateSifPdf({
    employees: [emp],
    employerId: "0000000172509",
    defaultAgentRoutingCode: EMPLOYER_BANK_ROUTING_CODE,
    year: 2026,
    month: 12,
  }).toString("latin1");

  assert.ok(pdf.includes("Person Code"), "SIF PDF must display Person Code header");
  assert.ok(!pdf.includes("Labour Card"), "SIF PDF must not display Labour Card header");
  assert.ok(pdf.includes("10016049367660"), "SIF PDF must retain Person Code value");
});
