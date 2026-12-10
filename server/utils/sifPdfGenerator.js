const { jsPDF } = require("jspdf");
const autoTableMod = require("jspdf-autotable");
const autoTable = autoTableMod.default || autoTableMod;

const {
  getAgentCode,
  getBankAccount,
  getPersonId,
  getPayableAmount,
  buildEdrPayload,
  resolveEmployerBankRoutingCode,
} = require("./sifUtils");

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function formatCurrency(amount) {
  const num = Number(amount) || 0;
  return `AED ${num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function presentationAmounts(emp) {
  const breakdown = emp.payrollBreakdown;
  if (breakdown) {
    return {
      basic: Number(breakdown.basic) || 0,
      hra: Number(breakdown.hra) || 0,
      allowances: Number(breakdown.allowances) || 0,
      deduction: Number(breakdown.deduction) || 0,
      net: getPayableAmount(emp),
    };
  }
  const sal = emp.salaryDetails || {};
  const travel = Number(sal.travelExp) || 0;
  const other = Number(sal.other) || 0;
  return {
    basic: Number(sal.basicSalary) || 0,
    hra: Number(sal.houseRent) || 0,
    allowances: Number(sal.totalAllowance) || travel + other,
    deduction: Number(sal.deduction) || 0,
    net: getPayableAmount(emp),
  };
}

function dedupeExcluded(lists) {
  const seen = new Set();
  const rows = [];
  lists.flat().forEach((row) => {
    if (!row) return;
    const key = `${row.staffId || ""}|${row.empId || ""}|${row.reason || ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    rows.push(row);
  });
  return rows;
}

/**
 * The supporting PDF is built from the same EDR payload as the SIF file.
 * Employees who fail person-code, agent-code or bank checks are excluded here
 * and listed with the caller-supplied company mismatches.
 */
function buildSifPdfDataset({
  employees = [],
  year,
  month,
  skipped = [],
  excludedByCompany = 0,
  attendanceRecords = [],
  leaveRequests = [],
}) {
  const payload = buildEdrPayload(employees, year, month, { attendanceRecords, leaveRequests });
  const excludedRows = dedupeExcluded([payload.skipped, skipped]);
  const companyListed = excludedRows.filter((row) =>
    /does not match selected Employer ID|Missing company assignment|company mismatch/i.test(
      String(row.reason || "")
    )
  ).length;
  const totalExcludedCount =
    excludedRows.length + Math.max(0, (Number(excludedByCompany) || 0) - companyListed);
  const includedCount = payload.includedEmployees.length;
  const totalSelectedCount = includedCount + totalExcludedCount;

  let totalBasic = 0;
  let totalHra = 0;
  let totalAllowances = 0;
  let totalDeductions = 0;
  const rows = payload.includedEmployees.map((emp) => {
    const money = presentationAmounts(emp);
    totalBasic += money.basic;
    totalHra += money.hra;
    totalAllowances += money.allowances;
    totalDeductions += money.deduction;
    return { emp, money };
  });

  return {
    rows,
    totalBasic,
    totalHra,
    totalAllowances,
    totalDeductions,
    totalNetSalary: payload.totalSalary,
    includedCount,
    excludedRows,
    totalExcludedCount,
    totalSelectedCount,
    edrCount: payload.edrLines.length,
  };
}

/**
 * Generate a supporting PDF document containing Section A (Employee Details)
 * and Section B (SIF Summary) matching the exact SIF dataset.
 */
function generateSifPdf({
  employees = [],
  employerId = "",
  companyCode = "",
  companyName = "",
  defaultAgentRoutingCode = "",
  year = new Date().getFullYear(),
  month = new Date().getMonth() + 1,
  generatedDate = new Date(),
  isIndividual = false,
  isAllCompanies = false,
  skipped = [],
  excludedByCompany = 0,
  fileRef = "",
  fileName = "",
  attendanceRecords = [],
  leaveRequests = [],
}) {
  const doc = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4" });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();

  const monthName = MONTH_NAMES[Number(month) - 1] || `Month ${month}`;
  const periodText = `${monthName} ${year}`;
  const genDateStr = generatedDate instanceof Date
    ? generatedDate.toLocaleString("en-GB", { timeZone: "Asia/Dubai" })
    : String(generatedDate);

  const dataset = buildSifPdfDataset({ employees, year, month, skipped, excludedByCompany, attendanceRecords, leaveRequests });
  const { totalBasic, totalHra, totalAllowances, totalDeductions, totalNetSalary, excludedRows, totalExcludedCount, totalSelectedCount } = dataset;

  const employeeRows = dataset.rows.map(({ emp, money }, idx) => {
    const agent = getAgentCode(emp);
    const bank = getBankAccount(emp);
    const personCode = getPersonId(emp);
    const employerLabel = String(emp.sifEmployerId || emp.companyCode || "")
      .replace(/[\s-]+/g, "");
    const nameCell = isAllCompanies && employerLabel
      ? `${emp.employeeName || "—"}\n${employerLabel}`
      : (emp.employeeName || "—");

    return [
      idx + 1,
      emp.employeeId || "—",
      nameCell,
      `${emp.department || "—"}\n${emp.designation || ""}`.trim(),
      personCode || "—",
      agent || "—",
      bank || "—",
      money.basic.toFixed(2),
      money.hra.toFixed(2),
      money.allowances.toFixed(2),
      money.deduction.toFixed(2),
      money.net.toFixed(2),
    ];
  });

  // ── Header Banner ────────────────────────────────────────────────────────
  doc.setFillColor(15, 23, 42); // slate-900
  doc.rect(0, 0, pageWidth, 24, "F");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.setTextColor(255, 255, 255);
  doc.text("SONASHI HRMS — SIF SUPPORTING REPORT & EMPLOYEE DETAILS", 14, 11);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(255, 255, 255);
  doc.text(`Payroll Month: ${periodText}`, pageWidth - 14, 11, { align: "right" });

  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.setTextColor(203, 213, 225); // slate-300
  doc.text(
    `Wages Protection System (WPS) Supporting Document | Payroll Period: ${periodText} | Scope: ${
      isIndividual
        ? "Individual Employee Export"
        : isAllCompanies
          ? "All Companies Combined Export"
          : "Company-Wide Export"
    }`,
    14,
    18
  );

  // ── Section B: SIF Summary & Metadata (Top Cards) ────────────────────────
  let currentY = 30;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(30, 41, 59); // slate-800
  doc.text("SECTION B — SIF PAYROLL & COMPANY SUMMARY", 14, currentY);

  currentY += 4;

  const cardWidth = (pageWidth - 28 - 8) / 3;
  const cardHeight = 28;

  // Card 1: Company Details
  doc.setDrawColor(226, 232, 240);
  doc.setFillColor(248, 250, 252);
  doc.roundedRect(14, currentY, cardWidth, cardHeight, 2, 2, "FD");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(71, 85, 105);
  doc.text("COMPANY INFORMATION", 18, currentY + 6);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(15, 23, 42);
  doc.text(`Company Name: ${companyName || "Sonashi General Trading LLC"}`, 18, currentY + 12);
  doc.text(`Company Code: ${companyCode || "—"}`, 18, currentY + 17);
  doc.text(
    isAllCompanies
      ? `Employer ID: ALL (combined grand total)`
      : `Employer ID (MOL 13-digit): ${employerId || "—"}`,
    18,
    currentY + 22
  );

  // Card 2: Period & Routing Info
  const card2X = 14 + cardWidth + 4;
  doc.roundedRect(card2X, currentY, cardWidth, cardHeight, 2, 2, "FD");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(71, 85, 105);
  doc.text("PAYROLL PERIOD & ROUTING", card2X + 4, currentY + 6);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(15, 23, 42);
  doc.text(`Payroll Period: ${periodText}`, card2X + 4, currentY + 12);
  doc.text(`Generated On: ${genDateStr}`, card2X + 4, currentY + 17);
  // SCR Column C = company employer bank routing only (never employee AGENTCODE)
  const routingDisplay = isAllCompanies
    ? "Per company SCR"
    : (resolveEmployerBankRoutingCode(defaultAgentRoutingCode) || "—");
  doc.text(`Agent Routing Code (SCR): ${routingDisplay}`, card2X + 4, currentY + 22);

  // Card 3: Financial Totals & Validation
  const card3X = card2X + cardWidth + 4;
  doc.setFillColor(240, 253, 244); // light green
  doc.setDrawColor(187, 247, 208);
  doc.roundedRect(card3X, currentY, cardWidth, cardHeight, 2, 2, "FD");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(21, 128, 61); // green-700
  doc.text("FINANCIAL TOTALS & VALIDATION", card3X + 4, currentY + 6);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  doc.setTextColor(15, 23, 42);
  doc.text(`Selected: ${totalSelectedCount} | Included: ${dataset.includedCount} | Excluded: ${totalExcludedCount}`, card3X + 4, currentY + 12);
  doc.text(`Total Deductions: ${formatCurrency(totalDeductions)}`, card3X + 4, currentY + 17);
  doc.setFont("helvetica", "bold");
  doc.text(`Final Net SIF Payable: ${formatCurrency(totalNetSalary)}`, card3X + 4, currentY + 22);

  currentY += cardHeight + 8;

  // Validation note banner
  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.5);
  if (totalExcludedCount > 0) {
    doc.setTextColor(194, 65, 12); // amber
    doc.text(
      `* Validation Note: ${dataset.includedCount} of ${totalSelectedCount} selected employee(s) valid and included in SIF. ${totalExcludedCount} selected employee(s) excluded (see Excluded Records summary below).`,
      14,
      currentY
    );
  } else {
    doc.setTextColor(22, 101, 52); // green
    doc.text(
      `* Validation Status: All ${dataset.includedCount} selected employee(s) verified against authoritative database records and eligible for SIF export (Total Selected: ${totalSelectedCount}, Excluded: 0).`,
      14,
      currentY
    );
  }

  currentY += 4;

  // ── Section A: Employee Details Table ────────────────────────────────────
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(30, 41, 59);
  doc.text("SECTION A — EMPLOYEE DETAILS & SALARY BREAKDOWN", 14, currentY + 4);

  const tableHeaders = [
    [
      "#",
      "Emp ID",
      "Employee Name",
      "Dept / Designation",
      "Person Code",
      "Agent Code",
      "IBAN / Account",
      "Basic",
      "HRA",
      "Allowances",
      "Deduction",
      "Net Pay",
    ],
  ];

  // Footer summary row
  const tableFoot = [
    [
      "",
      "Total",
      `${dataset.includedCount} Employee(s)`,
      "",
      "",
      "",
      "",
      totalBasic.toFixed(2),
      totalHra.toFixed(2),
      totalAllowances.toFixed(2),
      totalDeductions.toFixed(2),
      totalNetSalary.toFixed(2),
    ],
  ];

  const sectionAColumnStyles = {
    0: { cellWidth: 8, halign: "center" },
    1: { cellWidth: 17, halign: "center", fontStyle: "bold" },
    2: { cellWidth: 36, halign: "left" },
    3: { cellWidth: 28, halign: "left" },
    4: { cellWidth: 25, halign: "center" },
    5: { cellWidth: 20, halign: "center", fontStyle: "bold" },
    6: { cellWidth: 45, halign: "left" },
    7: { cellWidth: 17, halign: "right" },
    8: { cellWidth: 17, halign: "right" },
    9: { cellWidth: 18, halign: "right" },
    10: { cellWidth: 17, halign: "right" },
    11: { cellWidth: 21, halign: "right", fontStyle: "bold" },
  };

  autoTable(doc, {
    startY: currentY + 6,
    head: tableHeaders,
    body: employeeRows,
    foot: tableFoot,
    theme: "grid",
    showHead: "everyPage",
    rowPageBreak: "avoid",
    styles: {
      fontSize: 7.5,
      cellPadding: 2,
      overflow: "linebreak",
      valign: "middle",
      textColor: [15, 23, 42],
      minCellHeight: 6,
    },
    headStyles: {
      fillColor: [15, 23, 42],
      textColor: [255, 255, 255],
      fontStyle: "bold",
      fontSize: 8,
      halign: "center",
      valign: "middle",
    },
    footStyles: {
      fillColor: [241, 245, 249],
      textColor: [15, 23, 42],
      fontStyle: "bold",
      fontSize: 8,
      valign: "middle",
    },
    columnStyles: sectionAColumnStyles,
    didParseCell: (data) => {
      const colStyle = sectionAColumnStyles[data.column.index];
      if ((data.section === "head" || data.section === "foot") && colStyle?.halign) {
        data.cell.styles.halign = colStyle.halign;
      }
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252],
    },
    tableWidth: 269,
    margin: { left: 14, right: 14, top: 14, bottom: 16 },
    didDrawPage: (data) => {
      // Page numbering footer
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7.5);
      doc.setTextColor(148, 163, 184);
      doc.text(
        `Sonashi HRMS SIF Supporting Documentation — ${periodText} | SIF Ref: ${fileRef || "WPS-EXPORT"}`,
        14,
        pageHeight - 8
      );
      doc.text(
        `Page ${data.pageNumber}`,
        pageWidth - 25,
        pageHeight - 8
      );
    },
  });

  // If there are skipped records, add a small excluded records table on a new page or below
  if (excludedRows.length > 0) {
    const finalY = doc.lastAutoTable ? doc.lastAutoTable.finalY : currentY;
    if (finalY + 40 > pageHeight) {
      doc.addPage();
      currentY = 20;
    } else {
      currentY = finalY + 10;
    }

    doc.setFont("helvetica", "bold");
    doc.setFontSize(10);
    doc.setTextColor(185, 28, 28); // red-700
    doc.text("EXCLUDED / SKIPPED RECORDS SUMMARY", 14, currentY);

    const skippedHeaders = [["#", "Staff ID", "Employee Name", "EMPID / Work Permit", "Reason for Exclusion"]];
    const skippedBody = excludedRows.map((s, idx) => [
      idx + 1,
      s.staffId || "—",
      s.empName || "—",
      s.empId || "—",
      s.reason || "Missing mandatory data",
    ]);

    autoTable(doc, {
      startY: currentY + 3,
      head: skippedHeaders,
      body: skippedBody,
      theme: "grid",
      showHead: "everyPage",
      rowPageBreak: "avoid",
      styles: {
        fontSize: 7.5,
        cellPadding: 2,
        overflow: "linebreak",
        valign: "middle",
        textColor: [15, 23, 42],
      },
      headStyles: {
        fillColor: [185, 28, 28],
        textColor: [255, 255, 255],
        fontStyle: "bold",
        valign: "middle",
      },
      columnStyles: {
        0: { cellWidth: 10, halign: "center" },
        1: { cellWidth: 25, halign: "center" },
        2: { cellWidth: 50, halign: "left" },
        3: { cellWidth: 40, halign: "center" },
        4: { cellWidth: 144, halign: "left" },
      },
      tableWidth: 269,
      margin: { left: 14, right: 14, top: 14, bottom: 16 },
    });
  }

  return Buffer.from(doc.output("arraybuffer"));
}

module.exports = {
  generateSifPdf,
  buildSifPdfDataset,
  formatCurrency,
};
