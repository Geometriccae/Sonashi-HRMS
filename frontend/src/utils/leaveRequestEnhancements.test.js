import React from "react";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import employeeService from "../services/EmployeeService";
import leaveRequestService from "../services/LeaveRequestService";
import userService from "../services/UserService";
import AddLeaveRequestModal from "../components/leave-request/AddLeaveRequestModal";
import LeaveRequestTable from "../components/leave-request/LeaveRequestTable";
import LeaveApplicationFormModal from "../components/leave-request/LeaveApplicationFormModal";
import {
  buildLeaveBalancePreview,
  findLoggedInEmployeeRecord,
  formatDayUnitLabel,
  resolveEmployeeProfileId,
  teamEmployeeProfilePath,
} from "./leaveRequestEnhancements";

jest.mock(
  "react-router-dom",
  () => {
    const ReactLib = require("react");
    return {
      __esModule: true,
      Link: ({ to, state, children, ...rest }) =>
        ReactLib.createElement(
          "a",
          {
            href: typeof to === "string" ? to : "",
            "data-state": state ? JSON.stringify(state) : undefined,
            ...rest,
          },
          children
        ),
      useLocation: () => ({ pathname: "/leave-requests", search: "" }),
      useSearchParams: () => [new URLSearchParams(), jest.fn()],
      useNavigate: () => jest.fn(),
    };
  },
  { virtual: true }
);

jest.mock("../services/EmployeeService", () => ({
  __esModule: true,
  default: {
    getEmployeesList: jest.fn(),
    getEmployee: jest.fn(),
    invalidateCache: jest.fn(),
    onEmployeeDataChanged: jest.fn(() => () => {}),
  },
}));

jest.mock("../services/LeaveRequestService", () => ({
  __esModule: true,
  default: {
    getLeaveRequests: jest.fn(),
    createLeaveRequest: jest.fn(),
    approveLeaveRequest: jest.fn(),
    deleteLeaveRequest: jest.fn(),
    revertLeaveRequest: jest.fn(),
    bulkDelete: jest.fn(),
  },
}));

jest.mock("../services/UserService", () => ({
  __esModule: true,
  default: {
    getMe: jest.fn(),
  },
}));

jest.mock("../services/OptionService", () => ({
  __esModule: true,
  default: {
    getOptions: jest.fn(() => Promise.resolve([])),
    getExcludedDefaults: jest.fn(() => Promise.resolve([])),
    mergeWithDynamicOptions: jest.fn((defaults) => defaults || []),
  },
}));

jest.mock("../context/ToastContext", () => ({
  useToast: () => ({ showToast: jest.fn() }),
}));

const EMP_A_ID = "66aa00000000000000000001";
const EMP_B_ID = "66aa00000000000000000002";
const EMP_C_ID = "66aa00000000000000000003";
const USER_A_ID = "77bb00000000000000000099";

// Build a DOJ 1 year ago -> 12 completed months * 2.5 = 30 days entitlement
function monthsAgoIso(months) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() - months, 1);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}-01`;
}

describe("Sonashi HRMS – Leave Balance & Clickable Employee Name Enhancements", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
  });

  describe("1. Leave Balance Preview Helpers (reusing calculateLeaveBalance & calculateLeaveDays)", () => {
    test("computes 18 available, 3 requested, 15 remaining after request using existing rules", () => {
      const emp = { _id: EMP_A_ID, employeeId: "IDMO-001", employeeName: "Alice", doj: monthsAgoIso(12) };
      // 30 entitlement - 12 approved = 18 available; Pending/Rejected/Cancelled must NOT reduce balance
      const leaves = [
        { _id: "l1", employeeRecordId: EMP_A_ID, status: "Approved", startDate: "2026-02-01", endDate: "2026-02-13", leaveDays: 12 },
        { _id: "l2", employeeRecordId: EMP_A_ID, status: "Pending", startDate: "2026-03-01", endDate: "2026-03-06", leaveDays: 5 },
        { _id: "l3", employeeRecordId: EMP_A_ID, status: "Rejected", startDate: "2026-04-01", endDate: "2026-04-05", leaveDays: 4 },
        { _id: "l4", employeeRecordId: EMP_A_ID, status: "Cancelled", startDate: "2026-05-01", endDate: "2026-05-04", leaveDays: 3 },
      ];

      const preview = buildLeaveBalancePreview(emp, leaves, {
        startDate: "2026-12-15",
        endDate: "2026-12-18",
      });

      expect(preview.hasBalance).toBe(true);
      expect(preview.entitlement).toBe(30);
      expect(preview.totalTaken).toBe(12);
      expect(preview.availableBalance).toBe(18);
      expect(preview.requestedDays).toBe(3);
      expect(preview.remainingBalance).toBe(15);
    });

    test("handles employees with zero balance cleanly (shows 0 Days)", () => {
      const empZero = { _id: EMP_B_ID, employeeId: "IDMO-002", employeeName: "Bob", doj: monthsAgoIso(12) };
      const leaves = [
        { _id: "l10", employeeRecordId: EMP_B_ID, status: "Approved", startDate: "2026-01-01", endDate: "2026-01-31", leaveDays: 30 },
      ];

      const preview = buildLeaveBalancePreview(empZero, leaves);
      expect(preview.hasBalance).toBe(true);
      expect(preview.availableBalance).toBe(0);
      expect(formatDayUnitLabel(preview.availableBalance)).toBe("0 Days");
    });

    test("different employees get distinct dynamic balances and pending submission does not double-deduct", () => {
      const empA = { _id: EMP_A_ID, employeeId: "IDMO-001", employeeName: "Alice", doj: monthsAgoIso(12) };
      const empB = { _id: EMP_B_ID, employeeId: "IDMO-002", employeeName: "Bob", doj: monthsAgoIso(24) };
      const historyA = [
        { _id: "la1", employeeRecordId: EMP_A_ID, status: "Approved", startDate: "2026-01-10", endDate: "2026-01-15", leaveDays: 5 },
        { _id: "la2", employeeRecordId: EMP_A_ID, status: "Pending", startDate: "2026-12-20", endDate: "2026-12-23", leaveDays: 3 },
      ];
      const historyB = [
        { _id: "lb1", employeeRecordId: EMP_B_ID, status: "Approved", startDate: "2026-01-10", endDate: "2026-01-20", leaveDays: 10 },
      ];

      const previewA = buildLeaveBalancePreview(empA, historyA);
      const previewB = buildLeaveBalancePreview(empB, historyB);

      expect(previewA.availableBalance).toBe(25);
      expect(previewB.availableBalance).toBe(50);
    });

    test("resolves logged-in employee record using User.employeeId or emailId even when User._id !== Employee._id", () => {
      const employees = [
        { _id: EMP_A_ID, employeeId: "IDMO-001", employeeName: "Alice", emailId: "alice@sonashi.ae" },
        { _id: EMP_B_ID, employeeId: "IDMO-002", employeeName: "Bob", emailId: "bob@sonashi.ae" },
      ];
      const userMe = { _id: USER_A_ID, employeeId: EMP_B_ID, emailId: "bob@sonashi.ae", username: "bob" };
      const matched = findLoggedInEmployeeRecord(employees, userMe, USER_A_ID);
      expect(matched?._id).toBe(EMP_B_ID);
    });
  });

  describe("2. Employee Profile Route Helpers (never match by name alone)", () => {
    test("resolves canonical Employee._id across leave objects and ignores raw User._id", () => {
      expect(
        teamEmployeeProfilePath({
          employee: { _id: USER_A_ID, employeeId: EMP_A_ID },
          employeeRecordId: EMP_A_ID,
          employeeMaster: { _id: EMP_A_ID, employeeName: "Alice" },
        })
      ).toBe(`/teammanagement_salesleads/${EMP_A_ID}`);

      // Name-only record without unique Employee._id must return null (no name-based navigation)
      expect(
        resolveEmployeeProfileId({
          employee: { _id: USER_A_ID, username: "Alice" },
          employeeName: "Alice",
          employeeId: "IDMO-001",
        })
      ).toBe("");
      expect(teamEmployeeProfilePath({ employeeName: "Alice" })).toBeNull();
    });
  });

  describe("3. UI Integration – Leave Balance in AddLeaveRequestModal", () => {
    test("fetches and displays employee-specific balance for a logged-in employee before submission", async () => {
      localStorage.setItem("role", "employee");
      localStorage.setItem("userId", USER_A_ID);
      localStorage.setItem("username", "Alice");

      const empA = { _id: EMP_A_ID, employeeId: "IDMO-001", employeeName: "Alice", department: "Sales", reportingManager: "Kailash", doj: monthsAgoIso(12) };
      employeeService.getEmployeesList.mockResolvedValue([empA]);
      userService.getMe.mockResolvedValue({ _id: USER_A_ID, employeeId: EMP_A_ID, emailId: "alice@sonashi.ae", username: "Alice", leaveBalance: 18 });
      leaveRequestService.getLeaveRequests.mockResolvedValue([
        { _id: "l1", employeeRecordId: EMP_A_ID, status: "Approved", startDate: "2026-02-01", endDate: "2026-02-13", leaveDays: 12 },
      ]);

      render(
        <AddLeaveRequestModal isOpen={true} onClose={jest.fn()} onSubmit={jest.fn()} allLeaveRequests={[]} />
      );

      const banner = await screen.findByTestId("current-leave-balance-banner");
      await waitFor(() => {
        expect(banner).toHaveTextContent("18 Days");
      });
      expect(banner).toHaveTextContent("Current Available Leave Balance");
    });

    test("displays 0 Days when employee has zero available leave balance", async () => {
      localStorage.setItem("role", "employee");
      localStorage.setItem("userId", USER_A_ID);
      localStorage.setItem("username", "Bob");

      const empZero = { _id: EMP_B_ID, employeeId: "IDMO-002", employeeName: "Bob", department: "HR", reportingManager: "Kailash", doj: monthsAgoIso(12) };
      employeeService.getEmployeesList.mockResolvedValue([empZero]);
      userService.getMe.mockResolvedValue({ _id: USER_A_ID, employeeId: EMP_B_ID, username: "Bob", leaveBalance: 0 });
      leaveRequestService.getLeaveRequests.mockResolvedValue([
        { _id: "l2", employeeRecordId: EMP_B_ID, status: "Approved", startDate: "2026-01-01", endDate: "2026-01-31", leaveDays: 30 },
      ]);

      render(
        <AddLeaveRequestModal isOpen={true} onClose={jest.fn()} onSubmit={jest.fn()} allLeaveRequests={[]} />
      );

      const banner = await screen.findByTestId("current-leave-balance-banner");
      await waitFor(() => {
        expect(banner).toHaveTextContent("0 Days");
      });
    });
  });

  describe("4. UI Integration – Clickable Employee Names in Leave Management", () => {
    test("only employee names link to Team Management profile in LeaveRequestTable; row actions stay intact", async () => {
      localStorage.setItem("role", "admin");
      localStorage.setItem("userId", USER_A_ID);

      leaveRequestService.getLeaveRequests.mockResolvedValue({
        data: [
          {
            _id: "req1",
            employeeName: "Alice Johnson",
            employeeId: "IDMO-001",
            employeeRecordId: EMP_A_ID,
            employeeMaster: { _id: EMP_A_ID, employeeId: "IDMO-001", employeeName: "Alice Johnson", department: "Sales", reportingManager: "Kailash" },
            company: "Sonashi",
            department: "Sales",
            reportingManager: "Kailash",
            leaveType: "Annual Leave",
            startDate: "2026-12-10T00:00:00.000Z",
            endDate: "2026-12-13T00:00:00.000Z",
            leaveDays: 3,
            status: "Pending",
            appliedOn: "2026-12-01T00:00:00.000Z",
          },
          {
            _id: "req2",
            employeeName: "Charlie Brown",
            employeeId: "IDMO-003",
            employeeRecordId: EMP_C_ID,
            employeeMaster: { _id: EMP_C_ID, employeeId: "IDMO-003", employeeName: "Charlie Brown", department: "IT", reportingManager: "Mahesh" },
            company: "Sonashi",
            department: "IT",
            reportingManager: "Mahesh",
            leaveType: "Personal Leave",
            startDate: "2026-11-01T00:00:00.000Z",
            endDate: "2026-11-03T00:00:00.000Z",
            leaveDays: 2,
            status: "Rejected",
            appliedOn: "2026-10-25T00:00:00.000Z",
          },
        ],
        total: 2,
        metrics: { total: 2, pending: 1, approved: 0, rejected: 1 },
        filterOptions: { departments: ["IT", "Sales"], managers: ["Kailash", "Mahesh"] },
      });

      render(<LeaveRequestTable onUpdate={jest.fn()} />);

      const aliceLink = await screen.findByRole("link", { name: "Alice Johnson" });
      expect(aliceLink).toHaveAttribute("href", `/teammanagement_salesleads/${EMP_A_ID}`);

      const charlieLink = screen.getByRole("link", { name: "Charlie Brown" });
      expect(charlieLink).toHaveAttribute("href", `/teammanagement_salesleads/${EMP_C_ID}`);

      // Only employee name is inside the link (not employee ID code or full row text)
      expect(aliceLink).not.toHaveTextContent("IDMO-001");
      const rows = screen.getAllByRole("row");
      expect(rows[1]).not.toHaveAttribute("href");

      // Existing action button still works independently without navigating
      const viewButtons = screen.getAllByTitle("View Leave Details");
      expect(viewButtons).toHaveLength(2);
      fireEvent.click(viewButtons[0]);
      expect(await screen.findByText("Employee Leave Overview")).toBeInTheDocument();

      // Name inside Employee Leave Overview modal is also a link to the employee's profile
      const overviewLinks = screen.getAllByRole("link", { name: "Alice Johnson" });
      expect(overviewLinks.length).toBeGreaterThanOrEqual(2);
      overviewLinks.forEach((lnk) => {
        expect(lnk).toHaveAttribute("href", `/teammanagement_salesleads/${EMP_A_ID}`);
      });
    });

    test("LeaveApplicationFormModal links employee name directly to Team Management profile", async () => {
      const emp = { _id: EMP_B_ID, employeeId: "IDMO-002", employeeName: "Bob Smith", doj: monthsAgoIso(12), department: "Accounts" };
      employeeService.getEmployee.mockResolvedValue(emp);
      leaveRequestService.getLeaveRequests.mockResolvedValue([]);

      render(
        <LeaveApplicationFormModal
          isOpen={true}
          onClose={jest.fn()}
          leaveRequest={{
            _id: "req9",
            employeeName: "Bob Smith",
            employeeId: "IDMO-002",
            employeeRecordId: EMP_B_ID,
            leaveType: "Sick Leave",
            startDate: "2026-12-01",
            endDate: "2026-12-02",
            leaveDays: 1,
            status: "Approved",
            appliedOn: "2026-11-28",
          }}
          allLeaveRequests={[]}
        />
      );

      const links = await screen.findAllByRole("link", { name: "Bob Smith" });
      expect(links.length).toBeGreaterThanOrEqual(1);
      links.forEach((lnk) => {
        expect(lnk).toHaveAttribute("href", `/teammanagement_salesleads/${EMP_B_ID}`);
      });
    });
  });
});
