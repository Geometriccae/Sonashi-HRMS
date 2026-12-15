import { isEmployeeExcludedByVacation } from "./salaryReportEligibility";

describe("isEmployeeExcludedByVacation", () => {
  const zafar = {
    _id: "emp-zafar",
    employeeId: "IDMD-007",
    employeeName: "ZAFAR IQBAL MOHAMMAD AZIZ KHAN",
    employeeStatus: "Active",
    vacationStatus: "On Vacation",
    doj: "1992-01-01",
    travellingDate: "2026-05-01",
    leaveEndDate: "2026-12-31",
  };

  const zafarLeave = [
    {
      _id: "leave-zafar",
      employeeRecordId: "emp-zafar",
      employeeId: "IDMD-007",
      employeeName: "ZAFAR IQBAL MOHAMMAD AZIZ KHAN",
      status: "Approved",
      startDate: "2026-05-01",
      travellingDate: "2026-05-01",
      endDate: "2026-12-31",
      leaveType: "Vacation",
    },
  ];

  const workingEmp = {
    _id: "emp-working",
    employeeId: "IDMO-010",
    employeeName: "Working Employee",
    employeeStatus: "Active",
    vacationStatus: "Onsite",
    doj: "2022-01-01",
  };

  test("excludes Zafar Iqbal and other On Vacation employees during active period (All periods or covered month)", () => {
    const today = new Date("2026-12-10");
    expect(isEmployeeExcludedByVacation(zafar, { leaveRequests: zafarLeave, month: "All", year: "All", today })).toBe(true);
    expect(isEmployeeExcludedByVacation(zafar, { leaveRequests: zafarLeave, month: "December", year: "2026", today })).toBe(true);
    expect(isEmployeeExcludedByVacation(zafar, { leaveRequests: [], month: "November", year: "2026", today })).toBe(true);
  });

  test("excludes open-ended On Vacation employees (travellingDate without leaveEndDate)", () => {
    const openVac = {
      ...zafar,
      leaveEndDate: null,
    };
    const today = new Date("2026-12-10");
    expect(isEmployeeExcludedByVacation(openVac, { leaveRequests: [], month: "All", year: "All", today })).toBe(true);
    expect(isEmployeeExcludedByVacation(openVac, { leaveRequests: [], month: "December", year: "2026", today })).toBe(true);
    expect(isEmployeeExcludedByVacation(openVac, { leaveRequests: [], month: "April", year: "2026", today })).toBe(false);
  });

  test("does not exclude before vacation starts, after vacation ends, or for non-vacation employees", () => {
    const today = new Date("2026-12-10");
    expect(isEmployeeExcludedByVacation(zafar, { leaveRequests: zafarLeave, month: "April", year: "2026", today })).toBe(false);
    expect(isEmployeeExcludedByVacation(zafar, { leaveRequests: zafarLeave, month: "January", year: "2027", today })).toBe(false);
    expect(isEmployeeExcludedByVacation(workingEmp, { leaveRequests: zafarLeave, month: "All", year: "All", today })).toBe(false);
    expect(isEmployeeExcludedByVacation(workingEmp, { leaveRequests: zafarLeave, month: "December", year: "2026", today })).toBe(false);
  });

  test("handles partial-month leave and early return correctly", () => {
    const partialLeave = [
      {
        employeeRecordId: workingEmp._id,
        employeeId: workingEmp.employeeId,
        status: "Approved",
        startDate: "2026-12-05",
        endDate: "2026-12-10",
      },
    ];
    expect(isEmployeeExcludedByVacation(workingEmp, { leaveRequests: partialLeave, month: "December", year: "2026" })).toBe(false);

    const returnedEmp = {
      ...zafar,
      vacationStatus: "Vacation Approved",
      returnDate: "2026-10-15",
    };
    const todayAfterReturn = new Date("2026-12-10");
    expect(isEmployeeExcludedByVacation(returnedEmp, { leaveRequests: [], month: "November", year: "2026", today: todayAfterReturn })).toBe(false);
    expect(isEmployeeExcludedByVacation(returnedEmp, { leaveRequests: [], month: "All", year: "All", today: todayAfterReturn })).toBe(false);
  });
});
