import React, { useCallback, useEffect, useMemo, useState } from "react";
import Side from "./sidebar/Sidebar";
import TopNavbar, { PageBody, pageLayoutStyles } from "../components/TopNavbar";
import { writePersistedPath } from "../hooks/usePersistedListPage";
import emailSettingsService from "../services/EmailSettingsService";
import styles from "./EmailNotificationSettings.module.css";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const WORKFLOW_ITEMS = [
    {
        key: "leaveRequestSubmitted",
        label: "Leave Request Submitted",
        hint: "Email confirmation / Admin-submitted request dispatch when a leave request is created.",
    },
    {
        key: "managerApprovalNotification",
        label: "Manager Approval Notification",
        hint: "Send approval action email to assigned Approval Managers when leave is pending.",
    },
    {
        key: "hrLeaveRequestNotification",
        label: "HR Leave Request Notification",
        hint: "Notify HR recipients when a leave is submitted or when a manager responds.",
    },
    {
        key: "leaveApprovedNotification",
        label: "Leave Approved Notification",
        hint: "Send approval confirmation email to the employee once approved.",
    },
    {
        key: "leaveRejectedNotification",
        label: "Leave Rejected Notification",
        hint: "Send rejection notification email to the employee and Admins when rejected.",
    },
    {
        key: "leaveReminderNotification",
        label: "Leave Reminder Notification",
        hint: "Send automated 3-day reminder emails to managers who have not yet responded.",
    },
];

const NOTIFICATION_TYPE_OPTIONS = [
    "Manager Approval Notification",
    "HR Leave Request Notification",
    "Admin Leave Submission",
    "Leave Approved Notification",
    "Leave Rejected Notification",
    "Leave Reminder Notification",
    "Expiry Notification",
    "Test Email",
];

function isValidClientEmail(email) {
    const clean = String(email || "").trim().toLowerCase();
    if (!clean || !EMAIL_RE.test(clean)) return false;
    if (clean.includes("placeholder") || clean.endsWith("@example.com")) return false;
    return true;
}

function getCurrentUserRole() {
    try {
        const directRole = localStorage.getItem("role");
        if (directRole && String(directRole).trim()) {
            return String(directRole).toLowerCase().trim();
        }
        const raw = localStorage.getItem("user");
        if (!raw) return "";
        const parsed = JSON.parse(raw);
        return String(parsed?.role || "").toLowerCase().trim();
    } catch {
        return "";
    }
}

function formatDateTime(val) {
    if (!val) return "—";
    try {
        const dt = new Date(val);
        if (Number.isNaN(dt.getTime())) return "—";
        return dt.toLocaleString("en-GB", {
            day: "2-digit",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
        });
    } catch {
        return "—";
    }
}

const EmailNotificationSettings = () => {
    const isAdmin = useMemo(() => getCurrentUserRole() === "admin", []);

    const [activeTab, setActiveTab] = useState("config");
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [banner, setBanner] = useState(null); // { type: 'success'|'error', text: string }

    // Loaded state
    const [diagnostics, setDiagnostics] = useState(null);
    const [employeeOptions, setEmployeeOptions] = useState([]);
    const [envHrEmail, setEnvHrEmail] = useState("hr@sonashi.ae");
    const [systemAdminHrUsers, setSystemAdminHrUsers] = useState([]);

    // Editable settings
    const [managers, setManagers] = useState([]);
    const [additionalHrEmails, setAdditionalHrEmails] = useState([]);
    const [hrEmail, setHrEmail] = useState("");
    const [hrOverrideEnabled, setHrOverrideEnabled] = useState(false);
    const [hrOverrideEmail, setHrOverrideEmail] = useState("");
    const [workflows, setWorkflows] = useState({
        leaveRequestSubmitted: true,
        managerApprovalNotification: true,
        hrLeaveRequestNotification: true,
        leaveApprovedNotification: true,
        leaveRejectedNotification: true,
        leaveReminderNotification: true,
    });

    // Manager form state (Add / Edit)
    const [editingManagerIdx, setEditingManagerIdx] = useState(null);
    const [mgrNameInput, setMgrNameInput] = useState("");
    const [mgrEmailInput, setMgrEmailInput] = useState("");
    const [mgrEmployeeIdInput, setMgrEmployeeIdInput] = useState("");
    const [mgrDeptInput, setMgrDeptInput] = useState("");

    // Additional HR form state
    const [hrLabelInput, setHrLabelInput] = useState("");
    const [hrEmailInput, setHrEmailInput] = useState("");

    // SMTP testing & Send Test Email state
    const [testingSmtp, setTestingSmtp] = useState(false);
    const [smtpTestResult, setSmtpTestResult] = useState(null);
    const [testRecipient, setTestRecipient] = useState("");
    const [sendingTestEmail, setSendingTestEmail] = useState(false);
    const [testEmailResult, setTestEmailResult] = useState(null);

    // Email delivery logs state
    const [logs, setLogs] = useState([]);
    const [logsTotal, setLogsTotal] = useState(0);
    const [logsPage, setLogsPage] = useState(1);
    const [logsTotalPages, setLogsTotalPages] = useState(1);
    const [logsLoading, setLogsLoading] = useState(false);
    const [retryingLogId, setRetryingLogId] = useState(null);
    const [logFilters, setLogFilters] = useState({
        startDate: "",
        endDate: "",
        employee: "",
        recipient: "",
        notificationType: "",
        status: "",
    });

    useEffect(() => {
        writePersistedPath("email-notification-settings", "/email-notification-settings");
    }, []);

    const loadSettings = useCallback(async () => {
        if (!isAdmin) {
            setLoading(false);
            return;
        }
        setLoading(true);
        try {
            const res = await emailSettingsService.getSettings();
            const s = res?.settings || {};
            setManagers(Array.isArray(s.managers) ? s.managers : []);
            setAdditionalHrEmails(Array.isArray(s.additionalHrEmails) ? s.additionalHrEmails : []);
            setHrEmail(s.hrEmail || "");
            setHrOverrideEnabled(Boolean(s.hrOverrideEnabled));
            setHrOverrideEmail(s.hrOverrideEmail || "");
            setWorkflows({
                leaveRequestSubmitted: s.workflows?.leaveRequestSubmitted !== false,
                managerApprovalNotification: s.workflows?.managerApprovalNotification !== false,
                hrLeaveRequestNotification: s.workflows?.hrLeaveRequestNotification !== false,
                leaveApprovedNotification: s.workflows?.leaveApprovedNotification !== false,
                leaveRejectedNotification: s.workflows?.leaveRejectedNotification !== false,
                leaveReminderNotification: s.workflows?.leaveReminderNotification !== false,
            });
            setEnvHrEmail(res?.diagnostics?.hrEmail?.effectiveDefault || s.envHrEmail || "hr@sonashi.ae");
            setSystemAdminHrUsers(Array.isArray(s.systemAdminHrUsers) ? s.systemAdminHrUsers : []);
            setDiagnostics(res?.diagnostics || null);
            setEmployeeOptions(Array.isArray(res?.employeeOptions) ? res.employeeOptions : []);
        } catch (err) {
            setBanner({
                type: "error",
                text: err?.response?.data?.message || err?.message || "Failed to load email settings.",
            });
        } finally {
            setLoading(false);
        }
    }, [isAdmin]);

    const loadLogs = useCallback(
        async (page = 1, activeFilters = logFilters) => {
            if (!isAdmin) return;
            setLogsLoading(true);
            try {
                const params = { page, limit: 20 };
                Object.entries(activeFilters || {}).forEach(([k, v]) => {
                    if (v && String(v).trim()) params[k] = String(v).trim();
                });
                const res = await emailSettingsService.getLogs(params);
                setLogs(Array.isArray(res?.data) ? res.data : []);
                setLogsTotal(res?.total || 0);
                setLogsPage(res?.page || page);
                setLogsTotalPages(res?.totalPages || 1);
            } catch (err) {
                setBanner({
                    type: "error",
                    text: err?.response?.data?.message || err?.message || "Failed to load email delivery logs.",
                });
            } finally {
                setLogsLoading(false);
            }
        },
        [isAdmin, logFilters]
    );

    useEffect(() => {
        loadSettings();
    }, [loadSettings]);

    useEffect(() => {
        if (activeTab === "logs" && isAdmin) {
            loadLogs(1, logFilters);
        }
    }, [activeTab, isAdmin]); // eslint-disable-line react-hooks/exhaustive-deps

    if (!isAdmin) {
        return (
            <div className={`${styles.dashboardLayout} ${pageLayoutStyles.pageLayout}`}>
                <div className={styles.desktopSidebar}>
                    <Side />
                </div>
                <main className={pageLayoutStyles.pageMain}>
                    <TopNavbar title="Email Notification Settings" breadcrumb="Settings / Email Notification Settings" />
                    <PageBody>
                        <div className={styles.container}>
                            <div className={styles.alertError}>
                                Access Denied: Only authorized Admins can view or manage Email Notification Settings.
                            </div>
                        </div>
                    </PageBody>
                </main>
            </div>
        );
    }

    const handleSelectEmployeeForManager = (empObjectId) => {
        setMgrEmployeeIdInput(empObjectId);
        if (!empObjectId) return;
        const emp = employeeOptions.find((e) => String(e._id) === String(empObjectId));
        if (emp) {
            if (!mgrNameInput.trim()) setMgrNameInput(emp.employeeName || "");
            if (!mgrEmailInput.trim() && isValidClientEmail(emp.emailId)) setMgrEmailInput(emp.emailId);
            setMgrDeptInput(emp.department || "");
        }
    };

    const handleSaveManagerEntry = () => {
        setBanner(null);
        const name = mgrNameInput.trim();
        const email = mgrEmailInput.trim().toLowerCase();
        if (!name) {
            setBanner({ type: "error", text: "Please enter a manager name." });
            return;
        }
        if (!isValidClientEmail(email)) {
            setBanner({ type: "error", text: `Invalid manager email address: "${mgrEmailInput}".` });
            return;
        }
        const duplicateIdx = managers.findIndex(
            (m, i) => i !== editingManagerIdx && String(m.email || "").toLowerCase() === email
        );
        if (duplicateIdx >= 0) {
            setBanner({ type: "error", text: `Manager email "${email}" is already configured.` });
            return;
        }

        const matchedEmp = employeeOptions.find((e) => String(e._id) === String(mgrEmployeeIdInput));
        const entry = {
            managerName: name,
            email,
            employeeId: matchedEmp ? matchedEmp._id : (editingManagerIdx !== null ? managers[editingManagerIdx].employeeId : null),
            employeeCode: matchedEmp ? matchedEmp.employeeId : (editingManagerIdx !== null ? managers[editingManagerIdx].employeeCode : ""),
            department: mgrDeptInput.trim() || matchedEmp?.department || "",
            active: editingManagerIdx !== null ? managers[editingManagerIdx].active !== false : true,
        };

        if (editingManagerIdx !== null) {
            setManagers((prev) => prev.map((m, i) => (i === editingManagerIdx ? { ...m, ...entry } : m)));
        } else {
            setManagers((prev) => [...prev, entry]);
        }
        setEditingManagerIdx(null);
        setMgrNameInput("");
        setMgrEmailInput("");
        setMgrEmployeeIdInput("");
        setMgrDeptInput("");
    };

    const handleEditManager = (idx) => {
        const m = managers[idx];
        setEditingManagerIdx(idx);
        setMgrNameInput(m.managerName || "");
        setMgrEmailInput(m.email || "");
        setMgrEmployeeIdInput(m.employeeId || "");
        setMgrDeptInput(m.department || "");
    };

    const handleToggleManagerActive = (idx) => {
        setManagers((prev) => prev.map((m, i) => (i === idx ? { ...m, active: m.active === false } : m)));
    };

    const handleRemoveManager = (idx) => {
        setManagers((prev) => prev.filter((_, i) => i !== idx));
        if (editingManagerIdx === idx) {
            setEditingManagerIdx(null);
            setMgrNameInput("");
            setMgrEmailInput("");
            setMgrEmployeeIdInput("");
            setMgrDeptInput("");
        }
    };

    const handleAddHrRecipient = () => {
        setBanner(null);
        const email = hrEmailInput.trim().toLowerCase();
        const label = hrLabelInput.trim() || "HR Recipient";
        if (!isValidClientEmail(email)) {
            setBanner({ type: "error", text: `Invalid HR email address: "${hrEmailInput}".` });
            return;
        }
        if (additionalHrEmails.some((h) => String(h.email || "").toLowerCase() === email)) {
            setBanner({ type: "error", text: `HR email "${email}" is already in the list.` });
            return;
        }
        setAdditionalHrEmails((prev) => [...prev, { label, email, active: true }]);
        setHrLabelInput("");
        setHrEmailInput("");
    };

    const handleToggleHrActive = (idx) => {
        setAdditionalHrEmails((prev) => prev.map((h, i) => (i === idx ? { ...h, active: h.active === false } : h)));
    };

    const handleRemoveHrRecipient = (idx) => {
        setAdditionalHrEmails((prev) => prev.filter((_, i) => i !== idx));
    };

    const handleToggleWorkflow = (key) => {
        setWorkflows((prev) => ({ ...prev, [key]: !prev[key] }));
    };

    const handleSaveConfiguration = async () => {
        setBanner(null);
        const cleanHrEmail = hrEmail.trim().toLowerCase();

        if (cleanHrEmail && !isValidClientEmail(cleanHrEmail)) {
            setBanner({ type: "error", text: "Please enter a valid Primary HR Email address." });
            return;
        }
        if (hrOverrideEnabled && !isValidClientEmail(hrOverrideEmail)) {
            setBanner({ type: "error", text: "Please enter a valid HR override email address." });
            return;
        }
        setSaving(true);
        try {
            const res = await emailSettingsService.updateSettings({
                managers,
                additionalHrEmails,
                hrEmail: cleanHrEmail,
                hrOverrideEnabled,
                hrOverrideEmail,
                workflows,
            });
            const s = res?.settings || {};
            if (Array.isArray(s.managers)) setManagers(s.managers);
            if (Array.isArray(s.additionalHrEmails)) setAdditionalHrEmails(s.additionalHrEmails);
            setHrEmail(s.hrEmail || "");
            if (s.workflows) setWorkflows(s.workflows);
            if (res?.diagnostics) {
                setDiagnostics(res.diagnostics);
                if (res.diagnostics.hrEmail?.effectiveDefault) {
                    setEnvHrEmail(res.diagnostics.hrEmail.effectiveDefault);
                }
            }
            setBanner({ type: "success", text: res?.message || "Email notification settings saved successfully." });
        } catch (err) {
            setBanner({
                type: "error",
                text: err?.response?.data?.message || err?.message || "Failed to save email notification settings.",
            });
        } finally {
            setSaving(false);
        }
    };

    const handleTestSmtp = async () => {
        setBanner(null);
        setTestingSmtp(true);
        setSmtpTestResult(null);
        try {
            const res = await emailSettingsService.testSmtp();
            setSmtpTestResult(res);
            if (res?.diagnostics) setDiagnostics(res.diagnostics);
        } catch (err) {
            setSmtpTestResult({
                ok: false,
                error: err?.response?.data?.error || err?.message || "SMTP connection test failed.",
            });
        } finally {
            setTestingSmtp(false);
        }
    };

    const handleSendTestEmail = async (e) => {
        e.preventDefault();
        setBanner(null);
        if (!isValidClientEmail(testRecipient)) {
            setBanner({ type: "error", text: "Please enter a valid recipient email address for testing." });
            return;
        }
        setSendingTestEmail(true);
        setTestEmailResult(null);
        try {
            const res = await emailSettingsService.sendTestEmail(testRecipient.trim());
            setTestEmailResult(res);
        } catch (err) {
            setTestEmailResult({
                ok: false,
                smtpAccepted: false,
                error: err?.response?.data?.error || err?.message || "Failed to dispatch test email.",
            });
        } finally {
            setSendingTestEmail(false);
        }
    };

    const handleRetryLog = async (logId) => {
        setBanner(null);
        setRetryingLogId(logId);
        try {
            const res = await emailSettingsService.retryLog(logId);
            if (res?.ok) {
                setBanner({
                    type: "success",
                    text: `Retry succeeded for ${res.log?.recipientEmail || "recipient"} (Message ID: ${res.messageId || "Accepted"}).`,
                });
            } else {
                setBanner({
                    type: "error",
                    text: res?.error || "Retry did not succeed.",
                });
            }
            await loadLogs(logsPage, logFilters);
        } catch (err) {
            setBanner({
                type: "error",
                text: err?.response?.data?.error || err?.message || "Retry request failed.",
            });
        } finally {
            setRetryingLogId(null);
        }
    };

    return (
        <div className={`${styles.dashboardLayout} ${pageLayoutStyles.pageLayout}`}>
            <div className={styles.desktopSidebar}>
                <Side />
            </div>

            <main className={pageLayoutStyles.pageMain}>
                <TopNavbar title="Email Notification Settings" breadcrumb="Settings / Email Notification Settings" />

                <PageBody>
                    <div className={styles.container}>
                        <div className={styles.headerCard}>
                            <div className={styles.headerText}>
                                <div className={styles.headerEyebrow}>Admin Only • Notification Control Center</div>
                                <h1>Email Notification Settings</h1>
                                <p>
                                    Manage authorized Approval Managers, HR notification recipients, workflow email triggers,
                                    SMTP diagnostics, and real-time email delivery logs without modifying underlying leave approval rules.
                                </p>
                            </div>
                            <div className={styles.headerActions}>
                                <button
                                    type="button"
                                    className={styles.btnSecondary}
                                    onClick={loadSettings}
                                    disabled={loading}
                                >
                                    Refresh Status
                                </button>
                                <button
                                    type="button"
                                    className={styles.btnPrimary}
                                    onClick={handleSaveConfiguration}
                                    disabled={saving || loading}
                                >
                                    {saving ? "Saving..." : "Save Configuration"}
                                </button>
                            </div>
                        </div>

                        {banner && (
                            <div className={banner.type === "success" ? styles.alertSuccess : styles.alertError} role="alert">
                                {banner.text}
                            </div>
                        )}

                        {/* Hostinger & Environment Diagnostics */}
                        {diagnostics && (
                            <div className={styles.section}>
                                <div className={styles.sectionHeaderRow}>
                                    <div>
                                        <h2 className={styles.sectionTitle}>Backend Environment &amp; SMTP Diagnostics</h2>
                                        <p className={styles.sectionDesc}>
                                            Live environment variable inspection from backend runtime (SMTP passwords are never exposed).
                                        </p>
                                    </div>
                                    <span className={diagnostics.smtpConfigured ? styles.badgeActive : styles.badgeFailed}>
                                        {diagnostics.smtpConfigured ? "SMTP Env Configured" : `SMTP Issue: ${diagnostics.smtpStatusReason}`}
                                    </span>
                                </div>

                                <div className={styles.diagGrid}>
                                    <div className={styles.diagCard}>
                                        <div className={styles.diagLabel}>EMAIL_USER</div>
                                        <div className={styles.diagValue}>
                                            {diagnostics.emailUser?.set ? diagnostics.emailUser.masked : "NOT SET"}
                                        </div>
                                    </div>
                                    <div className={styles.diagCard}>
                                        <div className={styles.diagLabel}>EMAIL_PASS</div>
                                        <div className={styles.diagValue}>
                                            {diagnostics.emailPass?.set ? "Configured (Hidden)" : "NOT SET"}
                                        </div>
                                    </div>
                                    <div className={styles.diagCard}>
                                        <div className={styles.diagLabel}>SMTP Host / Port</div>
                                        <div className={styles.diagValue}>
                                            {diagnostics.smtpHost}:{diagnostics.smtpPort} ({diagnostics.smtpSecure ? "SSL" : "STARTTLS"})
                                        </div>
                                    </div>
                                    <div className={styles.diagCard}>
                                        <div className={styles.diagLabel}>BACKEND_URL</div>
                                        <div className={styles.diagValue}>
                                            {diagnostics.backendUrl?.value || "NOT SET"}
                                            {diagnostics.backendUrl?.source === "ui"
                                                ? " (UI Config)"
                                                : diagnostics.backendUrl?.source === "auto"
                                                    ? " (Auto-detected)"
                                                    : ""}
                                        </div>
                                    </div>
                                    <div className={styles.diagCard}>
                                        <div className={styles.diagLabel}>FRONTEND_URL</div>
                                        <div className={styles.diagValue}>
                                            {diagnostics.frontendUrl?.value || "NOT SET"}
                                            {diagnostics.frontendUrl?.source === "ui" && " (UI Config)"}
                                        </div>
                                    </div>
                                    <div className={styles.diagCard}>
                                        <div className={styles.diagLabel}>HR_EMAIL</div>
                                        <div className={styles.diagValue}>
                                            {diagnostics.hrEmail?.effectiveDefault || "hr@sonashi.ae"}
                                            {diagnostics.hrEmail?.source === "ui"
                                                ? " (UI Config)"
                                                : diagnostics.hrEmail?.source === "override"
                                                    ? " (Override)"
                                                    : !diagnostics.hrEmail?.envSet && " (Default Fallback)"}
                                        </div>
                                    </div>
                                </div>

                                {Array.isArray(diagnostics.warnings) && diagnostics.warnings.length > 0 && (
                                    <div className={styles.warningList}>
                                        {diagnostics.warnings.map((w, idx) => (
                                            <div key={idx} className={styles.warningBox}>
                                                ⚠ {w}
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Tabs */}
                        <div className={styles.tabs} role="tablist">
                            <button
                                type="button"
                                role="tab"
                                aria-selected={activeTab === "config"}
                                className={`${styles.tabBtn} ${activeTab === "config" ? styles.tabBtnActive : ""}`}
                                onClick={() => setActiveTab("config")}
                            >
                                Recipients &amp; Workflows
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={activeTab === "smtp"}
                                className={`${styles.tabBtn} ${activeTab === "smtp" ? styles.tabBtnActive : ""}`}
                                onClick={() => setActiveTab("smtp")}
                            >
                                SMTP Test &amp; Diagnostics
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={activeTab === "logs"}
                                className={`${styles.tabBtn} ${activeTab === "logs" ? styles.tabBtnActive : ""}`}
                                onClick={() => setActiveTab("logs")}
                            >
                                Email Delivery Logs
                            </button>
                        </div>

                        {loading ? (
                            <div className={styles.section}>Loading email notification configuration...</div>
                        ) : activeTab === "config" ? (
                            <>
                                {/* A. Manager Email Configuration */}
                                <div className={styles.section}>
                                    <div className={styles.sectionHeaderRow}>
                                        <div>
                                            <h2 className={styles.sectionTitle}>A. Manager Email Configuration</h2>
                                            <p className={styles.sectionDesc}>
                                                Configure Approval Manager recipients and map them to existing employee profiles. Inactive managers will not receive emails.
                                            </p>
                                        </div>
                                    </div>

                                    <div className={styles.formGrid}>
                                        <div className={styles.fieldGroup}>
                                            <label htmlFor="mgr-emp-map">Map Existing Employee (Optional)</label>
                                            <select
                                                id="mgr-emp-map"
                                                className={styles.select}
                                                value={mgrEmployeeIdInput}
                                                onChange={(e) => handleSelectEmployeeForManager(e.target.value)}
                                            >
                                                <option value="">-- Select Employee --</option>
                                                {employeeOptions.map((emp) => (
                                                    <option key={emp._id} value={emp._id}>
                                                        {emp.employeeName} ({emp.employeeId})
                                                    </option>
                                                ))}
                                            </select>
                                        </div>
                                        <div className={styles.fieldGroup}>
                                            <label htmlFor="mgr-name">Manager Name</label>
                                            <input
                                                id="mgr-name"
                                                type="text"
                                                className={styles.input}
                                                placeholder="e.g. Kailash"
                                                value={mgrNameInput}
                                                onChange={(e) => setMgrNameInput(e.target.value)}
                                            />
                                        </div>
                                        <div className={styles.fieldGroup}>
                                            <label htmlFor="mgr-email">Manager Email</label>
                                            <input
                                                id="mgr-email"
                                                type="email"
                                                className={styles.input}
                                                placeholder="manager@sonashi.ae"
                                                value={mgrEmailInput}
                                                onChange={(e) => setMgrEmailInput(e.target.value)}
                                            />
                                        </div>
                                        <div className={styles.fieldGroup}>
                                            <label htmlFor="mgr-dept">Department</label>
                                            <input
                                                id="mgr-dept"
                                                type="text"
                                                className={styles.input}
                                                placeholder="e.g. Management"
                                                value={mgrDeptInput}
                                                onChange={(e) => setMgrDeptInput(e.target.value)}
                                            />
                                        </div>
                                        <div>
                                            <button
                                                type="button"
                                                className={styles.btnPrimary}
                                                onClick={handleSaveManagerEntry}
                                            >
                                                {editingManagerIdx !== null ? "Update Manager" : "Add Manager"}
                                            </button>
                                            {editingManagerIdx !== null && (
                                                <button
                                                    type="button"
                                                    className={styles.btnSecondary}
                                                    style={{ marginLeft: 8 }}
                                                    onClick={() => {
                                                        setEditingManagerIdx(null);
                                                        setMgrNameInput("");
                                                        setMgrEmailInput("");
                                                        setMgrEmployeeIdInput("");
                                                        setMgrDeptInput("");
                                                    }}
                                                >
                                                    Cancel
                                                </button>
                                            )}
                                        </div>
                                    </div>

                                    <div className={styles.tableWrap}>
                                        <table className={styles.table}>
                                            <thead>
                                                <tr>
                                                    <th>Manager Name</th>
                                                    <th>Registered Email</th>
                                                    <th>Mapped Employee</th>
                                                    <th>Department</th>
                                                    <th>Status</th>
                                                    <th>Actions</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {managers.length === 0 ? (
                                                    <tr>
                                                        <td colSpan={6}>No managers configured yet.</td>
                                                    </tr>
                                                ) : (
                                                    managers.map((m, idx) => (
                                                        <tr key={`${m.email}-${idx}`}>
                                                            <td><strong>{m.managerName}</strong></td>
                                                            <td>{m.email}</td>
                                                            <td>{m.employeeCode || "—"}</td>
                                                            <td>{m.department || "—"}</td>
                                                            <td>
                                                                <span className={m.active !== false ? styles.badgeActive : styles.badgeInactive}>
                                                                    {m.active !== false ? "Active" : "Inactive"}
                                                                </span>
                                                            </td>
                                                            <td style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                                                <button
                                                                    type="button"
                                                                    className={styles.btnSmall}
                                                                    onClick={() => handleEditManager(idx)}
                                                                >
                                                                    Edit
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    className={styles.btnSmall}
                                                                    onClick={() => handleToggleManagerActive(idx)}
                                                                >
                                                                    {m.active !== false ? "Deactivate" : "Activate"}
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    className={styles.btnDangerSmall}
                                                                    onClick={() => handleRemoveManager(idx)}
                                                                >
                                                                    Remove
                                                                </button>
                                                            </td>
                                                        </tr>
                                                    ))
                                                )}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>

                                {/* B. HR Email Configuration */}
                                <div className={styles.section}>
                                    <h2 className={styles.sectionTitle}>B. HR Email Configuration</h2>
                                    <p className={styles.sectionDesc}>
                                        HR notifications preserve the configured HR_EMAIL environment variable and system Admin/HR user directory unless an explicit override is enabled.
                                    </p>

                                    <div className={styles.diagGrid} style={{ marginBottom: 16 }}>
                                        <div className={styles.diagCard}>
                                            <div className={styles.diagLabel}>Effective Primary HR Email</div>
                                            <div className={styles.diagValue}>{envHrEmail}</div>
                                        </div>
                                        <div className={styles.diagCard}>
                                            <div className={styles.diagLabel}>System Admin / HR Users</div>
                                            <div className={styles.diagValue}>
                                                {systemAdminHrUsers.length > 0
                                                    ? systemAdminHrUsers.map((u) => `${u.username} (${u.email})`).join(", ")
                                                    : "Loaded dynamically from database"}
                                            </div>
                                        </div>
                                    </div>

                                    <div className={styles.formGrid} style={{ marginBottom: 16 }}>
                                        <div className={styles.fieldGroup} style={{ maxWidth: 420 }}>
                                            <label htmlFor="primary-hr-email">Primary HR Email (UI Configurable)</label>
                                            <input
                                                id="primary-hr-email"
                                                type="email"
                                                className={styles.input}
                                                placeholder="hr@sonashi.ae"
                                                value={hrEmail}
                                                onChange={(e) => setHrEmail(e.target.value)}
                                            />
                                        </div>
                                    </div>

                                    <div style={{ marginBottom: 16, padding: "12px 14px", borderRadius: 10, border: "1px solid #e2e8f0", background: "#f8fafc" }}>
                                        <label className={styles.switchLabel}>
                                            <input
                                                type="checkbox"
                                                checked={hrOverrideEnabled}
                                                onChange={(e) => setHrOverrideEnabled(e.target.checked)}
                                            />
                                            <span>Enable Explicit HR_EMAIL Override (replaces default HR_EMAIL resolution)</span>
                                        </label>
                                        {hrOverrideEnabled && (
                                            <div className={styles.fieldGroup} style={{ marginTop: 10, maxWidth: 360 }}>
                                                <label htmlFor="hr-override-email">Override Primary HR Email</label>
                                                <input
                                                    id="hr-override-email"
                                                    type="email"
                                                    className={styles.input}
                                                    placeholder="melvin@sonashi.ae"
                                                    value={hrOverrideEmail}
                                                    onChange={(e) => setHrOverrideEmail(e.target.value)}
                                                />
                                            </div>
                                        )}
                                    </div>

                                    <div className={styles.formGrid}>
                                        <div className={styles.fieldGroup}>
                                            <label htmlFor="hr-add-label">Recipient Label</label>
                                            <input
                                                id="hr-add-label"
                                                type="text"
                                                className={styles.input}
                                                placeholder="e.g. HR Coordinator"
                                                value={hrLabelInput}
                                                onChange={(e) => setHrLabelInput(e.target.value)}
                                            />
                                        </div>
                                        <div className={styles.fieldGroup}>
                                            <label htmlFor="hr-add-email">Additional HR Email</label>
                                            <input
                                                id="hr-add-email"
                                                type="email"
                                                className={styles.input}
                                                placeholder="hr-team@sonashi.ae"
                                                value={hrEmailInput}
                                                onChange={(e) => setHrEmailInput(e.target.value)}
                                            />
                                        </div>
                                        <div>
                                            <button type="button" className={styles.btnPrimary} onClick={handleAddHrRecipient}>
                                                Add HR Recipient
                                            </button>
                                        </div>
                                    </div>

                                    {additionalHrEmails.length > 0 && (
                                        <div className={styles.tableWrap}>
                                            <table className={styles.table}>
                                                <thead>
                                                    <tr>
                                                        <th>Label</th>
                                                        <th>Email</th>
                                                        <th>Status</th>
                                                        <th>Actions</th>
                                                    </tr>
                                                </thead>
                                                <tbody>
                                                    {additionalHrEmails.map((h, idx) => (
                                                        <tr key={`${h.email}-${idx}`}>
                                                            <td>{h.label || "HR Recipient"}</td>
                                                            <td>{h.email}</td>
                                                            <td>
                                                                <span className={h.active !== false ? styles.badgeActive : styles.badgeInactive}>
                                                                    {h.active !== false ? "Active" : "Inactive"}
                                                                </span>
                                                            </td>
                                                            <td style={{ display: "flex", gap: 6 }}>
                                                                <button
                                                                    type="button"
                                                                    className={styles.btnSmall}
                                                                    onClick={() => handleToggleHrActive(idx)}
                                                                >
                                                                    {h.active !== false ? "Deactivate" : "Activate"}
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    className={styles.btnDangerSmall}
                                                                    onClick={() => handleRemoveHrRecipient(idx)}
                                                                >
                                                                    Remove
                                                                </button>
                                                            </td>
                                                        </tr>
                                                    ))}
                                                </tbody>
                                            </table>
                                        </div>
                                    )}
                                </div>

                                {/* C. Notification Workflow Configuration */}
                                <div className={styles.section}>
                                    <h2 className={styles.sectionTitle}>C. Notification Workflow Configuration</h2>
                                    <p className={styles.sectionDesc}>
                                        Enable or disable individual email notification events without altering leave approval logic or balance rules.
                                    </p>

                                    <div className={styles.workflowGrid}>
                                        {WORKFLOW_ITEMS.map((item) => (
                                            <div key={item.key} className={styles.workflowItem}>
                                                <div>
                                                    <div className={styles.workflowTitle}>{item.label}</div>
                                                    <div className={styles.workflowHint}>{item.hint}</div>
                                                </div>
                                                <label className={styles.switchLabel}>
                                                    <input
                                                        type="checkbox"
                                                        aria-label={item.label}
                                                        checked={workflows[item.key] !== false}
                                                        onChange={() => handleToggleWorkflow(item.key)}
                                                    />
                                                    <span>{workflows[item.key] !== false ? "Enabled" : "Disabled"}</span>
                                                </label>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            </>
                        ) : activeTab === "smtp" ? (
                            <>
                                {/* SMTP Connection Verification */}
                                <div className={styles.section}>
                                    <div className={styles.sectionHeaderRow}>
                                        <div>
                                            <h2 className={styles.sectionTitle}>Test SMTP Connection</h2>
                                            <p className={styles.sectionDesc}>
                                                Validates backend SMTP handshake and credentials using EMAIL_USER and EMAIL_PASS in server environment variables.
                                            </p>
                                        </div>
                                        <button
                                            type="button"
                                            className={styles.btnPrimary}
                                            onClick={handleTestSmtp}
                                            disabled={testingSmtp}
                                        >
                                            {testingSmtp ? "Testing SMTP..." : "Test SMTP Connection"}
                                        </button>
                                    </div>

                                    {smtpTestResult && (
                                        <div className={smtpTestResult.ok ? styles.alertSuccess : styles.alertError} role="status">
                                            <div>
                                                <strong>{smtpTestResult.ok ? "SMTP Verified:" : "SMTP Connection Failed:"}</strong>{" "}
                                                {smtpTestResult.ok ? smtpTestResult.message : smtpTestResult.error}
                                                {smtpTestResult.code ? ` (Code: ${smtpTestResult.code})` : ""}
                                            </div>
                                            {smtpTestResult.diagnosticHint && (
                                                <div style={{ marginTop: 6, fontSize: 12.5 }}>
                                                    <strong>Next Step:</strong> {smtpTestResult.diagnosticHint}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>

                                {/* Send Diagnostic Test Email */}
                                <div className={styles.section}>
                                    <h2 className={styles.sectionTitle}>Send Test Email</h2>
                                    <p className={styles.sectionDesc}>
                                        Send a diagnostic message via the backend SMTP transporter and inspect exact SMTP acceptance details.
                                    </p>

                                    <form onSubmit={handleSendTestEmail} className={styles.formGrid} style={{ maxWidth: 620 }}>
                                        <div className={styles.fieldGroup}>
                                            <label htmlFor="test-email-recipient">Recipient Email Address</label>
                                            <input
                                                id="test-email-recipient"
                                                type="email"
                                                className={styles.input}
                                                placeholder="admin-test@sonashi.ae"
                                                value={testRecipient}
                                                onChange={(e) => setTestRecipient(e.target.value)}
                                                required
                                            />
                                        </div>
                                        <div>
                                            <button type="submit" className={styles.btnPrimary} disabled={sendingTestEmail}>
                                                {sendingTestEmail ? "Sending Test Email..." : "Send Test Email"}
                                            </button>
                                        </div>
                                    </form>

                                    {testEmailResult && (
                                        <div
                                            className={testEmailResult.ok ? styles.alertSuccess : styles.alertError}
                                            style={{ marginTop: 14 }}
                                            role="status"
                                        >
                                            <div>
                                                <strong>
                                                    {testEmailResult.smtpAccepted
                                                        ? "SMTP Server Accepted Email"
                                                        : "SMTP Dispatch Failed"}
                                                </strong>
                                                {testEmailResult.messageId && ` • Message ID: ${testEmailResult.messageId}`}
                                            </div>
                                            {testEmailResult.smtpResponse && (
                                                <div style={{ marginTop: 4, fontSize: 12.5 }}>
                                                    SMTP Response: {testEmailResult.smtpResponse}
                                                </div>
                                            )}
                                            {testEmailResult.error && (
                                                <div style={{ marginTop: 4, fontSize: 12.5 }}>
                                                    Error: {testEmailResult.error}
                                                </div>
                                            )}
                                            {testEmailResult.deliveryNote && (
                                                <div style={{ marginTop: 6, fontSize: 12.5 }}>
                                                    <strong>Delivery Distinction:</strong> {testEmailResult.deliveryNote}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            </>
                        ) : (
                            /* Email Delivery Logs */
                            <div className={styles.section}>
                                <div className={styles.sectionHeaderRow}>
                                    <div>
                                        <h2 className={styles.sectionTitle}>Email Delivery Logs</h2>
                                        <p className={styles.sectionDesc}>
                                            Audit trail of per-recipient SMTP results, failures, and safe manual retries.
                                        </p>
                                    </div>
                                    <button
                                        type="button"
                                        className={styles.btnSecondary}
                                        onClick={() => loadLogs(logsPage, logFilters)}
                                        disabled={logsLoading}
                                    >
                                        {logsLoading ? "Loading..." : "Refresh Logs"}
                                    </button>
                                </div>

                                <div className={styles.formGrid} style={{ marginBottom: 14 }}>
                                    <div className={styles.fieldGroup}>
                                        <label htmlFor="filter-start-date">From Date</label>
                                        <input
                                            id="filter-start-date"
                                            type="date"
                                            className={styles.input}
                                            value={logFilters.startDate}
                                            onChange={(e) => setLogFilters((p) => ({ ...p, startDate: e.target.value }))}
                                        />
                                    </div>
                                    <div className={styles.fieldGroup}>
                                        <label htmlFor="filter-end-date">To Date</label>
                                        <input
                                            id="filter-end-date"
                                            type="date"
                                            className={styles.input}
                                            value={logFilters.endDate}
                                            onChange={(e) => setLogFilters((p) => ({ ...p, endDate: e.target.value }))}
                                        />
                                    </div>
                                    <div className={styles.fieldGroup}>
                                        <label htmlFor="filter-employee">Employee</label>
                                        <input
                                            id="filter-employee"
                                            type="text"
                                            className={styles.input}
                                            placeholder="Name or ID"
                                            value={logFilters.employee}
                                            onChange={(e) => setLogFilters((p) => ({ ...p, employee: e.target.value }))}
                                        />
                                    </div>
                                    <div className={styles.fieldGroup}>
                                        <label htmlFor="filter-recipient">Recipient</label>
                                        <input
                                            id="filter-recipient"
                                            type="text"
                                            className={styles.input}
                                            placeholder="Email"
                                            value={logFilters.recipient}
                                            onChange={(e) => setLogFilters((p) => ({ ...p, recipient: e.target.value }))}
                                        />
                                    </div>
                                    <div className={styles.fieldGroup}>
                                        <label htmlFor="filter-type">Notification Type</label>
                                        <select
                                            id="filter-type"
                                            className={styles.select}
                                            value={logFilters.notificationType}
                                            onChange={(e) => setLogFilters((p) => ({ ...p, notificationType: e.target.value }))}
                                        >
                                            <option value="">All Types</option>
                                            {NOTIFICATION_TYPE_OPTIONS.map((t) => (
                                                <option key={t} value={t}>{t}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div className={styles.fieldGroup}>
                                        <label htmlFor="filter-status">Status</label>
                                        <select
                                            id="filter-status"
                                            className={styles.select}
                                            value={logFilters.status}
                                            onChange={(e) => setLogFilters((p) => ({ ...p, status: e.target.value }))}
                                        >
                                            <option value="">All Statuses</option>
                                            <option value="Sent">Sent</option>
                                            <option value="Failed">Failed</option>
                                            <option value="Pending">Pending</option>
                                        </select>
                                    </div>
                                    <div style={{ display: "flex", gap: 8 }}>
                                        <button
                                            type="button"
                                            className={styles.btnPrimary}
                                            onClick={() => loadLogs(1, logFilters)}
                                        >
                                            Apply Filters
                                        </button>
                                        <button
                                            type="button"
                                            className={styles.btnSecondary}
                                            onClick={() => {
                                                const empty = {
                                                    startDate: "",
                                                    endDate: "",
                                                    employee: "",
                                                    recipient: "",
                                                    notificationType: "",
                                                    status: "",
                                                };
                                                setLogFilters(empty);
                                                loadLogs(1, empty);
                                            }}
                                        >
                                            Reset
                                        </button>
                                    </div>
                                </div>

                                <div className={styles.tableWrap}>
                                    <table className={styles.table}>
                                        <thead>
                                            <tr>
                                                <th>Leave Request ID</th>
                                                <th>Employee Name</th>
                                                <th>Notification Type</th>
                                                <th>Recipient Email</th>
                                                <th>Sent Date &amp; Time</th>
                                                <th>Delivery Status</th>
                                                <th>Failure Reason</th>
                                                <th>Retry Status</th>
                                                <th>Action</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {logsLoading ? (
                                                <tr>
                                                    <td colSpan={9}>Loading delivery logs...</td>
                                                </tr>
                                            ) : logs.length === 0 ? (
                                                <tr>
                                                    <td colSpan={9}>No email delivery logs matched your filters.</td>
                                                </tr>
                                            ) : (
                                                logs.map((log) => (
                                                    <tr key={log._id}>
                                                        <td>{log.leaveRef || log.leaveRequestId || "—"}</td>
                                                        <td>{log.employeeName || "—"}</td>
                                                        <td>{log.notificationType}</td>
                                                        <td>{log.recipientEmail}</td>
                                                        <td>{formatDateTime(log.sentAt || log.createdAt)}</td>
                                                        <td>
                                                            <span
                                                                className={
                                                                    log.deliveryStatus === "Sent"
                                                                        ? styles.badgeActive
                                                                        : log.deliveryStatus === "Failed"
                                                                            ? styles.badgeFailed
                                                                            : styles.badgePending
                                                                }
                                                            >
                                                                {log.deliveryStatus}
                                                            </span>
                                                        </td>
                                                        <td style={{ maxWidth: 240, wordBreak: "break-word" }}>
                                                            {log.failureReason || "—"}
                                                        </td>
                                                        <td>
                                                            {log.retryStatus || "None"}
                                                            {log.retryCount > 0 ? ` (${log.retryCount})` : ""}
                                                        </td>
                                                        <td>
                                                            {log.deliveryStatus !== "Sent" ? (
                                                                <button
                                                                    type="button"
                                                                    className={styles.btnSmall}
                                                                    disabled={retryingLogId === log._id}
                                                                    onClick={() => handleRetryLog(log._id)}
                                                                >
                                                                    {retryingLogId === log._id ? "Retrying..." : "Retry"}
                                                                </button>
                                                            ) : (
                                                                <span style={{ fontSize: 12, color: "#64748b" }}>Completed</span>
                                                            )}
                                                        </td>
                                                    </tr>
                                                ))
                                            )}
                                        </tbody>
                                    </table>
                                </div>

                                <div className={styles.pagination}>
                                    <span>
                                        Showing page {logsPage} of {logsTotalPages} ({logsTotal} total logs)
                                    </span>
                                    <div style={{ display: "flex", gap: 8 }}>
                                        <button
                                            type="button"
                                            className={styles.btnSecondary}
                                            disabled={logsPage <= 1 || logsLoading}
                                            onClick={() => loadLogs(logsPage - 1, logFilters)}
                                        >
                                            Previous
                                        </button>
                                        <button
                                            type="button"
                                            className={styles.btnSecondary}
                                            disabled={logsPage >= logsTotalPages || logsLoading}
                                            onClick={() => loadLogs(logsPage + 1, logFilters)}
                                        >
                                            Next
                                        </button>
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>
                </PageBody>
            </main>
        </div>
    );
};

export default EmailNotificationSettings;
