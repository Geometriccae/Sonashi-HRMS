import config, { getApiBaseUrl } from "../config/config";
import ExcelJS from "exceljs";
import { saveAs } from "file-saver";

const ALL_EMPLOYERS = "ALL";

const buildExportParams = (month, year, options = {}) => {
  const employerId = typeof options === "object" ? options.employerId : options;
  const isExplicitIndividual =
    typeof options === "object" &&
    (options.mode === "individual" || options.isIndividual || "employeeId" in options);
  const employeeId = typeof options === "object" ? options.employeeId : null;
  const params = new URLSearchParams({ month: String(month), year: String(year) });
  const employerRaw = String(employerId || "").trim();
  if (employerRaw.toUpperCase() === ALL_EMPLOYERS) {
    params.set("employerId", ALL_EMPLOYERS);
  } else {
    const employerDigits = employerRaw.replace(/\D/g, "");
    if (employerDigits) params.set("employerId", employerDigits);
  }
  if (isExplicitIndividual) {
    params.set("mode", "individual");
    if (employeeId != null) params.set("employeeId", String(employeeId).trim());
  } else if (employeeId) {
    params.set("employeeId", String(employeeId).trim());
  }
  return params;
};

class SifService {
  constructor() {
    const raw = (config.API_BASE_URL || "").trim();
    let apiRoot;
    if (raw.startsWith("http://") || raw.startsWith("https://")) {
      apiRoot = raw.replace(/\/$/, "");
      if (!apiRoot.endsWith("/api")) {
        apiRoot = apiRoot.endsWith("/") ? `${apiRoot}api` : `${apiRoot}/api`;
      }
    } else {
      const host = getApiBaseUrl();
      apiRoot = host ? `${host.replace(/\/$/, "")}/api` : "/api";
    }
    this.baseURL = `${apiRoot}/sif`;
  }

  getAuthToken() {
    return localStorage.getItem("token");
  }

  getAuthHeaders(json = true) {
    const token = this.getAuthToken();
    const headers = {};
    if (token && token !== "null" && token !== "undefined") {
      headers.Authorization = `Bearer ${token}`;
    }
    if (json) headers["Content-Type"] = "application/json";
    return headers;
  }

  async getSettings() {
    const res = await fetch(`${this.baseURL}/settings`, {
      headers: this.getAuthHeaders(),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Failed to load SIF settings");
    return res.json();
  }

  async saveSettings(payload) {
    const res = await fetch(`${this.baseURL}/settings`, {
      method: "PUT",
      headers: this.getAuthHeaders(),
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Failed to save SIF settings");
    return res.json();
  }

  async deleteCompanySettings(companyCode) {
    const res = await fetch(`${this.baseURL}/settings/company/${encodeURIComponent(companyCode)}`, {
      method: "DELETE",
      headers: this.getAuthHeaders(),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Failed to delete Company SIF configuration");
    return res.json();
  }

  async previewExport(month, year, options = {}) {
    const employerId = typeof options === "object" ? options.employerId : options;
    const isExplicitIndividual =
      typeof options === "object" &&
      (options.mode === "individual" || options.isIndividual || "employeeId" in options);
    const employeeId = typeof options === "object" ? options.employeeId : null;
    const params = new URLSearchParams({ month: String(month), year: String(year) });
    if (employerId) params.set("employerId", String(employerId).replace(/\D/g, ""));
    if (isExplicitIndividual) {
      params.set("mode", "individual");
      if (employeeId != null) params.set("employeeId", String(employeeId).trim());
    } else if (employeeId) {
      params.set("employeeId", String(employeeId).trim());
    }
    const res = await fetch(`${this.baseURL}/export/sif/preview?${params}`, {
      headers: this.getAuthHeaders(),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Preview failed");
    return res.json();
  }

  /** Salary Report payroll/WPS rows for a month — the same rows the SIF is built from. */
  async getSalaryReportRows(month, year) {
    const params = new URLSearchParams({ month: String(month), year: String(year) });
    const res = await fetch(`${this.baseURL}/salary-report?${params}`, {
      headers: this.getAuthHeaders(),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Failed to load salary report payroll data");
    return res.json();
  }

  async getAudit(month, year) {
    const params = new URLSearchParams({ month: String(month), year: String(year) });
    const res = await fetch(`${this.baseURL}/audit?${params}`, {
      headers: this.getAuthHeaders(),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Failed to load SIF audit");
    return res.json();
  }

  async fetchSifBlob(month, year, options = {}) {
    const params = buildExportParams(month, year, options);
    const res = await fetch(`${this.baseURL}/export/sif?${params}`, {
      headers: this.getAuthHeaders(false),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "SIF export failed");
    }
    const blob = await res.blob();
    const sifText = await blob.text();
    const downloadBlob = new Blob([sifText], { type: "text/plain;charset=utf-8" });
    const fileEdrCount = sifText
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("EDR,")).length;
    const disposition = res.headers.get("Content-Disposition") || "";
    const match = disposition.match(/filename="?([^"]+)"?/i);
    const fileName = match?.[1] || `export_${year}_${month}.SIF`;

    let skipped = [];
    const skipHeader = res.headers.get("X-SIF-Skip-Summary");
    if (skipHeader) {
      try {
        skipped = JSON.parse(atob(skipHeader));
      } catch {
        skipped = [];
      }
    }

    return {
      blob: downloadBlob,
      fileName,
      edrCount: Number(res.headers.get("X-SIF-Edr-Count") || fileEdrCount),
      skippedCount: Number(res.headers.get("X-SIF-Skipped") || 0),
      excludedByCompany: Number(res.headers.get("X-SIF-Excluded-Company") || 0),
      totalSalary: Number(res.headers.get("X-SIF-Total") || 0),
      isIndividual: res.headers.get("X-SIF-Is-Individual") === "true",
      isAllCompanies: res.headers.get("X-SIF-Is-All-Companies") === "true",
      companyCount: Number(res.headers.get("X-SIF-Company-Count") || 0),
      employeeId: res.headers.get("X-SIF-Employee-Id") || null,
      agentCode: res.headers.get("X-SIF-Agent-Code") || null,
      skipped,
    };
  }

  async exportSif(month, year, options = {}) {
    const result = await this.fetchSifBlob(month, year, options);
    saveAs(result.blob, result.fileName);
    return result;
  }

  async auditMappings() {
    const res = await fetch(`${this.baseURL}/audit`, {
      headers: this.getAuthHeaders(),
    });
    if (!res.ok) {
      throw new Error((await res.json().catch(() => ({}))).message || "SIF audit failed");
    }
    return res.json();
  }

  async importSif(file) {
    const formData = new FormData();
    formData.append("file", file);
    const res = await fetch(`${this.baseURL}/import/sif`, {
      method: "POST",
      headers: this.getAuthHeaders(false),
      body: formData,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "SIF import failed");
    return data;
  }

  async exportExcel(month, year) {
    const params = new URLSearchParams();
    if (month) params.set("month", String(month));
    if (year) params.set("year", String(year));
    const qs = params.toString();
    const res = await fetch(`${this.baseURL}/export/excel-data${qs ? `?${qs}` : ""}`, {
      headers: this.getAuthHeaders(),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Excel export failed");
    }
    const { headers, redHeaders, rows } = await res.json();
    const redSet = new Set(redHeaders || []);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("SIF");
    sheet.addRow(headers);

    const headerRow = sheet.getRow(1);
    headerRow.eachCell((cell, colNumber) => {
      const header = headers[colNumber - 1];
      cell.font = {
        bold: true,
        color: redSet.has(header) ? { argb: "FFFF0000" } : { argb: "FF000000" },
      };
      if (redSet.has(header)) {
        cell.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: "FFFFFF99" },
        };
      }
    });

    rows.forEach((row) => {
      sheet.addRow(headers.map((h) => row[h]));
    });

    headers.forEach((h, i) => {
      sheet.getColumn(i + 1).width = Math.max(12, h.length + 4);
    });

    const buffer = await workbook.xlsx.writeBuffer();
    const fileName = `SIF_Employees_${year || "all"}_${month || "all"}.xlsx`;
    saveAs(
      new Blob([buffer], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
      fileName
    );
    return { fileName, rowCount: rows.length };
  }

  async importExcel(file) {
    const formData = new FormData();
    formData.append("file", file);
    const res = await fetch(`${this.baseURL}/import/excel`, {
      method: "POST",
      headers: this.getAuthHeaders(false),
      body: formData,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Excel import failed");
    return data;
  }

  async fetchSifPdfBlob(month, year, options = {}) {
    const params = buildExportParams(month, year, options);
    const res = await fetch(`${this.baseURL}/export/pdf?${params}`, {
      headers: this.getAuthHeaders(false),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "SIF PDF export failed");
    }
    const blob = await res.blob();
    const disposition = res.headers.get("Content-Disposition") || "";
    const match = disposition.match(/filename="?([^"]+)"?/i);
    const fileName = match?.[1] || `SIF_Summary_${year}_${month}.pdf`;
    return {
      blob,
      fileName,
      edrCount: Number(res.headers.get("X-SIF-Edr-Count") || 0),
      totalSalary: Number(res.headers.get("X-SIF-Total") || 0),
      isAllCompanies: res.headers.get("X-SIF-Is-All-Companies") === "true",
      companyCount: Number(res.headers.get("X-SIF-Company-Count") || 0),
    };
  }

  async downloadSifPdf(month, year, options = {}) {
    const result = await this.fetchSifPdfBlob(month, year, options);
    saveAs(result.blob, result.fileName);
    return result;
  }

  async uploadImportBatch(file, options = {}) {
    const formData = new FormData();
    formData.append("file", file);
    if (options.employerId) formData.append("employerId", options.employerId);
    if (options.companyCode) formData.append("companyCode", options.companyCode);
    const params = new URLSearchParams();
    if (options.month) params.set("month", String(options.month));
    if (options.year) params.set("year", String(options.year));
    if (options.employerId) params.set("employerId", String(options.employerId));

    const res = await fetch(`${this.baseURL}/import-batch/upload?${params}`, {
      method: "POST",
      headers: this.getAuthHeaders(false),
      body: formData,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Failed to upload and stage import file");
    return data;
  }

  async getImportBatches() {
    const res = await fetch(`${this.baseURL}/import-batch`, {
      headers: this.getAuthHeaders(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Failed to load import batches");
    return data;
  }

  async getImportBatch(batchId) {
    const res = await fetch(`${this.baseURL}/import-batch/${encodeURIComponent(batchId)}`, {
      headers: this.getAuthHeaders(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Failed to load import batch details");
    return data;
  }

  async approveImportBatch(batchId) {
    const res = await fetch(`${this.baseURL}/import-batch/${encodeURIComponent(batchId)}/approve`, {
      method: "POST",
      headers: this.getAuthHeaders(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Failed to approve import batch");
    return data;
  }

  async rejectImportBatch(batchId, reason = "") {
    const res = await fetch(`${this.baseURL}/import-batch/${encodeURIComponent(batchId)}/reject`, {
      method: "POST",
      headers: this.getAuthHeaders(),
      body: JSON.stringify({ reason }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Failed to reject import batch");
    return data;
  }

  async downloadApprovedBatchSif(batchId) {
    const res = await fetch(`${this.baseURL}/import-batch/${encodeURIComponent(batchId)}/export-sif`, {
      headers: this.getAuthHeaders(false),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to export SIF from approved batch");
    }
    const blob = await res.blob();
    const disposition = res.headers.get("Content-Disposition") || "";
    const match = disposition.match(/filename="?([^"]+)"?/i);
    const fileName = match?.[1] || `SIF_Approved_${batchId}.SIF`;
    saveAs(blob, fileName);
    return { fileName };
  }

  async downloadApprovedBatchPdf(batchId) {
    const res = await fetch(`${this.baseURL}/import-batch/${encodeURIComponent(batchId)}/export-pdf`, {
      headers: this.getAuthHeaders(false),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Failed to export PDF from approved batch");
    }
    const blob = await res.blob();
    const disposition = res.headers.get("Content-Disposition") || "";
    const match = disposition.match(/filename="?([^"]+)"?/i);
    const fileName = match?.[1] || `SIF_Approved_${batchId}.pdf`;
    saveAs(blob, fileName);
    return { fileName };
  }
}

const sifService = new SifService();
export default sifService;
