import React from "react";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import EmailNotificationSettings from "./EmailNotificationSettings";
import emailSettingsService from "../services/EmailSettingsService";

jest.mock(
    "react-router-dom",
    () => ({
        __esModule: true,
        useSearchParams: () => [new URLSearchParams(), jest.fn()],
    }),
    { virtual: true }
);

jest.mock("./sidebar/Sidebar", () => {
    const ReactLib = require("react");
    return function MockSidebar() {
        return ReactLib.createElement("aside", { "data-testid": "mock-sidebar" });
    };
});

jest.mock("../components/TopNavbar", () => {
    const ReactLib = require("react");
    const TopNavbar = ({ title }) => ReactLib.createElement("header", null, title);
    const PageBody = ({ children }) => ReactLib.createElement("div", null, children);
    return {
        __esModule: true,
        default: TopNavbar,
        PageBody,
        pageLayoutStyles: { pageMain: "pageMain" },
    };
});

jest.mock("../services/EmailSettingsService", () => ({
    __esModule: true,
    default: {
        getSettings: jest.fn(),
        updateSettings: jest.fn(),
        getDiagnostics: jest.fn(),
        testSmtp: jest.fn(),
        sendTestEmail: jest.fn(),
        getLogs: jest.fn(),
        retryLog: jest.fn(),
    },
}));

const BASE_RESPONSE = {
    settings: {
        managers: [
            {
                managerName: "Kailash",
                email: "kailash@sonashi.ae",
                employeeCode: "EMP001",
                department: "Management",
                active: true,
            },
            {
                managerName: "Mahesh",
                email: "mahesh@sonashi.ae",
                employeeCode: "EMP002",
                department: "Management",
                active: true,
            },
        ],
        additionalHrEmails: [{ label: "HR Backup", email: "melvin@sonashi.ae", active: true }],
        hrOverrideEnabled: false,
        hrOverrideEmail: "",
        envHrEmail: "hr@sonashi.ae",
        systemAdminHrUsers: [{ username: "admin", email: "admin@sonashi.ae", role: "admin" }],
        workflows: {
            leaveRequestSubmitted: true,
            managerApprovalNotification: true,
            hrLeaveRequestNotification: true,
            leaveApprovedNotification: true,
            leaveRejectedNotification: true,
            leaveReminderNotification: true,
        },
    },
    diagnostics: {
        nodeEnv: "production",
        smtpConfigured: true,
        smtpStatusReason: "configured",
        smtpHost: "smtp.gmail.com",
        smtpPort: 587,
        smtpSecure: false,
        emailUser: { set: true, valid: true, masked: "hr***@sonashi.ae" },
        emailPass: { set: true },
        backendUrl: { set: true, value: "https://backend.sonashi.in", isLocalhost: false },
        frontendUrl: { set: true, value: "https://hrms.sonashi.in", isLocalhost: false },
        hrEmail: { envSet: true, envValue: "hr@sonashi.ae", effectiveDefault: "hr@sonashi.ae" },
        warnings: [],
    },
    employeeOptions: [
        {
            _id: "emp_101",
            employeeId: "EMP101",
            employeeName: "Tariq Manager",
            department: "Operations",
            emailId: "tariq@sonashi.ae",
        },
    ],
};

describe("EmailNotificationSettings page", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        localStorage.clear();
        emailSettingsService.getSettings.mockResolvedValue(JSON.parse(JSON.stringify(BASE_RESPONSE)));
        emailSettingsService.updateSettings.mockResolvedValue({
            message: "Email notification settings updated successfully.",
            settings: BASE_RESPONSE.settings,
            diagnostics: BASE_RESPONSE.diagnostics,
        });
        emailSettingsService.testSmtp.mockResolvedValue({
            ok: true,
            message: "SMTP connection verified successfully (smtp.gmail.com:587).",
        });
        emailSettingsService.sendTestEmail.mockResolvedValue({
            ok: true,
            smtpAccepted: true,
            recipientEmail: "check@sonashi.ae",
            messageId: "<diag-001@gmail.com>",
            smtpResponse: "250 2.0.0 OK",
            deliveryNote:
                "SMTP server accepted this test email (verified via messageId/accepted response). Confirmed inbox arrival depends on the recipient mail provider (check Inbox and Spam/Junk).",
        });
        emailSettingsService.getLogs.mockResolvedValue({
            data: [
                {
                    _id: "log_sent_1",
                    leaveRef: "LV-100",
                    employeeName: "Zafar Iqbal",
                    notificationType: "Manager Approval Notification",
                    recipientEmail: "kailash@sonashi.ae",
                    sentAt: "2026-12-10T09:00:00Z",
                    deliveryStatus: "Sent",
                    failureReason: "",
                    retryStatus: "None",
                    retryCount: 0,
                },
                {
                    _id: "log_fail_2",
                    leaveRef: "LV-101",
                    employeeName: "Sara Ali",
                    notificationType: "HR Leave Request Notification",
                    recipientEmail: "hr@sonashi.ae",
                    createdAt: "2026-12-11T10:00:00Z",
                    deliveryStatus: "Failed",
                    failureReason: "EAUTH 535",
                    retryStatus: "None",
                    retryCount: 0,
                },
            ],
            total: 2,
            page: 1,
            limit: 20,
            totalPages: 1,
        });
        emailSettingsService.retryLog.mockResolvedValue({
            ok: true,
            messageId: "<retry-101@gmail.com>",
            log: { _id: "log_fail_2", recipientEmail: "hr@sonashi.ae", deliveryStatus: "Sent", retryStatus: "Succeeded" },
        });
    });

    test("1. Non-admin user sees Access Denied and cannot call admin email APIs", () => {
        localStorage.setItem("role", "employee");
        render(<EmailNotificationSettings />);

        expect(screen.getByText(/Access Denied/i)).toBeInTheDocument();
        expect(emailSettingsService.getSettings).not.toHaveBeenCalled();
    });

    test("2. Admin loads configuration, diagnostics without exposed passwords, and manages managers, HR, and workflows", async () => {
        localStorage.setItem("role", "admin");
        render(<EmailNotificationSettings />);

        await waitFor(() => {
            expect(screen.getByText("Kailash")).toBeInTheDocument();
        });

        expect(screen.getByText("Configured (Hidden)")).toBeInTheDocument();
        expect(screen.getByText("https://backend.sonashi.in")).toBeInTheDocument();
        expect(screen.getAllByText("hr@sonashi.ae").length).toBeGreaterThanOrEqual(1);

        // Add invalid manager email -> shows validation error
        fireEvent.change(screen.getByLabelText("Manager Name"), { target: { value: "Invalid Mgr" } });
        fireEvent.change(screen.getByLabelText("Manager Email"), { target: { value: "not-an-email" } });
        fireEvent.click(screen.getByRole("button", { name: "Add Manager" }));
        expect(screen.getByRole("alert")).toHaveTextContent(/Invalid manager email/i);

        // Select mapped employee and add manager
        fireEvent.change(screen.getByLabelText("Manager Name"), { target: { value: "" } });
        fireEvent.change(screen.getByLabelText("Manager Email"), { target: { value: "" } });
        fireEvent.change(screen.getByLabelText(/Map Existing Employee/i), { target: { value: "emp_101" } });
        fireEvent.click(screen.getByRole("button", { name: "Add Manager" }));
        expect(screen.getByText("tariq@sonashi.ae")).toBeInTheDocument();

        // Toggle Leave Reminder Notification workflow off and Save
        const reminderSwitch = screen.getByLabelText("Leave Reminder Notification");
        fireEvent.click(reminderSwitch);

        fireEvent.click(screen.getByRole("button", { name: "Save Configuration" }));

        await waitFor(() => {
            expect(emailSettingsService.updateSettings).toHaveBeenCalledWith(
                expect.objectContaining({
                    managers: expect.arrayContaining([
                        expect.objectContaining({ email: "tariq@sonashi.ae", employeeId: "emp_101" }),
                    ]),
                    workflows: expect.objectContaining({
                        leaveReminderNotification: false,
                    }),
                })
            );
        });
    });

    test("3. SMTP Connection Test & Send Test Email display acceptance and messageId", async () => {
        localStorage.setItem("role", "admin");
        render(<EmailNotificationSettings />);

        await waitFor(() => {
            expect(screen.getByText("Kailash")).toBeInTheDocument();
        });

        fireEvent.click(screen.getByRole("tab", { name: /SMTP Test & Diagnostics/i }));

        fireEvent.click(screen.getByRole("button", { name: "Test SMTP Connection" }));
        await waitFor(() => {
            expect(screen.getByText(/SMTP Verified:/i)).toBeInTheDocument();
        });

        fireEvent.change(screen.getByLabelText(/Recipient Email Address/i), {
            target: { value: "check@sonashi.ae" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Send Test Email" }));

        await waitFor(() => {
            expect(screen.getByText(/SMTP Server Accepted Email/i)).toBeInTheDocument();
        });
        expect(emailSettingsService.sendTestEmail).toHaveBeenCalledWith("check@sonashi.ae");
        expect(screen.getByText(/<diag-001@gmail.com>/i)).toBeInTheDocument();
    });

    test("4. Email Delivery Logs tab supports filtering and safe retry on failed logs", async () => {
        localStorage.setItem("role", "admin");
        render(<EmailNotificationSettings />);

        await waitFor(() => {
            expect(screen.getByText("Kailash")).toBeInTheDocument();
        });

        fireEvent.click(screen.getByRole("tab", { name: /Email Delivery Logs/i }));

        await waitFor(() => {
            expect(screen.getByText("Zafar Iqbal")).toBeInTheDocument();
        });
        expect(screen.getByText("Sara Ali")).toBeInTheDocument();

        // Sent row has Completed text; Failed row has Retry button
        const retryButtons = screen.getAllByRole("button", { name: "Retry" });
        expect(retryButtons).toHaveLength(1);
        expect(screen.getByText("Completed")).toBeInTheDocument();

        fireEvent.click(retryButtons[0]);
        await waitFor(() => {
            expect(emailSettingsService.retryLog).toHaveBeenCalledWith("log_fail_2");
        });

        // Apply filter
        fireEvent.change(screen.getByLabelText("Status"), { target: { value: "Failed" } });
        fireEvent.click(screen.getByRole("button", { name: "Apply Filters" }));

        await waitFor(() => {
            expect(emailSettingsService.getLogs).toHaveBeenCalledWith(
                expect.objectContaining({ status: "Failed" })
            );
        });
    });
});
