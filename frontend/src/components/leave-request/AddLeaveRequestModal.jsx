import React, { useState, useEffect } from "react";
import { Link } from "react-router-dom";
import "../DateInput.css";
import { useDateBaselines } from "../../utils/dateFieldReset";
import { useToast } from "../../context/ToastContext";
import leaveRequestService from "../../services/LeaveRequestService";
import EmployeeService from "../../services/EmployeeService";
import UserService from "../../services/UserService";
import InputField from "../InputField";
import Dropdown from "../DropDown";
import DatePickerModal from "../DatePickerModal";
import DateInput from "../DateInput";
import Select from "react-select";
import { OFFICIAL_HOLIDAYS_2026 } from "../../utils/leaveHolidays";
import calendarIcon from "../../assets/dashboard/calendar.svg";
import {
    calculateLeaveDays,
    getApprovedLeavesForEmployee,
} from "../../utils/leaveCalculator";
import { fetchEmployeeLeaveHistory } from "../../utils/fetchEmployeeLeaveHistory";
import {
    buildLeaveBalancePreview,
    findLoggedInEmployeeRecord,
    formatDayUnitLabel,
    teamEmployeeProfilePath,
} from "../../utils/leaveRequestEnhancements";
import { formatExperienceLabel } from "../../utils/yetToGoHelpers";
import { buildLeaveHistoryYears, leaveBelongsToHistoryYear } from "../../utils/yearOptions";
import { DEPARTMENT_OPTIONS_DEFAULT } from "../../constants/employeeDropdownOptions";
import OptionService from "../../services/OptionService";
import { toSearchableEmployeeOption, filterReactSelectEmployeeOption, isNonWorkingEmployeeStatus, employeesForNativeSelect } from "../../utils/employeeStatusDisplay";
import ApprovalManagerSelect from "./ApprovalManagerSelect";
import ReportingManagerSelect from "./ReportingManagerSelect";
import "./LeaveForm.css";

function AddLeaveRequestModal({ isOpen, onClose, onSubmit, allLeaveRequests, initialEmployeeId = null, onEditLeave }) {
    const { showToast } = useToast();
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [employees, setEmployees] = useState([]);
    const [employeeLeaveHistory, setEmployeeLeaveHistory] = useState([]);
    const [isLoadingBalance, setIsLoadingBalance] = useState(false);
    const [meProfile, setMeProfile] = useState(null);
    const [userRole, setUserRole] = useState("");
    const [error, setError] = useState("");
    const [loggedInUser, setLoggedInUser] = useState({ id: "", username: "" });
    const [formData, setFormData] = useState({
        employeeId: "",
        employeeName: "",
        company: "Sonashi",
        department: "",
        reportingManager: "",
        approvalManagers: [],
        approvalManager: "",
        approvalManagers: ["Kailash", "Mahesh"],
        approvalManager: "Kailash",
        leaveType: "Personal Leave",
        startDate: "",
        endDate: "",
        reason: "",
        requestAirfare: false
    });
    const [datePickerOpen, setDatePickerOpen] = useState(false);
    const [datePickerField, setDatePickerField] = useState(null); // 'start' | 'end'
    const { setBaselines, getResetValue } = useDateBaselines({ start: "", end: "" });
    const [dynamicDepartmentOptions, setDynamicDepartmentOptions] = useState([]);
    const [dynamicReportingManagerOptions, setDynamicReportingManagerOptions] = useState([]);
    const [dynamicApprovalManagerOptions, setDynamicApprovalManagerOptions] = useState([]);
    const [selectedYearDetails, setSelectedYearDetails] = useState(null); // { year, leaves }
    const [leaveEntitlementType, setLeaveEntitlementType] = useState('New Leave'); // 'New Leave' | 'Past Leave'

    const currentRole = String(userRole || "").toLowerCase();
    const isAdmin = currentRole === "admin";
    const isHR = currentRole === "hr";
    const isManager = isAdmin || isHR;

    useEffect(() => {
        const role = localStorage.getItem("role") || "";
        const username = localStorage.getItem("username") || "";
        const userId = localStorage.getItem("userId") || "";

        setUserRole(role);
        setLoggedInUser({ id: userId, username: username });
    }, [isOpen]);

    useEffect(() => {
        if (isOpen) {
            fetchEmployees();
            fetchDepartmentOptions();
            fetchReportingManagerOptions();
            fetchApprovalManagerOptions();

            const r = String(localStorage.getItem("role") || "").toLowerCase();
            const isM = r === "admin" || r === "hr";

            if (!isM && !initialEmployeeId) {
                UserService.getMe()
                    .then((meData) => setMeProfile(meData || null))
                    .catch(() => setMeProfile(null));
            } else {
                setMeProfile(null);
            }

            const targetEmpId = initialEmployeeId || (isM ? "" : (localStorage.getItem("userId") || ""));
            const targetEmp = targetEmpId ? employees.find(e => String(e._id) === String(targetEmpId)) : null;

            setFormData({
                employeeId: targetEmp ? targetEmp._id : targetEmpId,
                employeeName: targetEmp ? (targetEmp.employeeName || targetEmp.name || "") : (isM ? "" : (localStorage.getItem("username") || "")),
                company: "Sonashi",
                department: targetEmp?.department || "",
                reportingManager: targetEmp?.reportingManager || "",
                approvalManagers: ["Kailash", "Mahesh"],
                approvalManager: "Kailash",
                leaveType: "Personal Leave",
                startDate: "",
                endDate: "",
                reason: "",
                requestAirfare: false,
                visaExpiryDate: targetEmp?.visaExpiryDate ? new Date(targetEmp.visaExpiryDate).toISOString().split('T')[0] : ""
            });
            setError("");
            setSelectedYearDetails(null);
            setBaselines({ start: "", end: "" });
        } else {
            setEmployeeLeaveHistory([]);
            setMeProfile(null);
            setIsLoadingBalance(false);
        }
    }, [isOpen]);

    useEffect(() => {
        if (!isOpen || !formData.employeeId || !/^[a-fA-F0-9]{24}$/.test(String(formData.employeeId))) {
            if (!formData.employeeId) setEmployeeLeaveHistory([]);
            setIsLoadingBalance(false);
            return;
        }
        let cancelled = false;
        setIsLoadingBalance(true);
        (async () => {
            try {
                const rows = await fetchEmployeeLeaveHistory(formData.employeeId);
                if (!cancelled) setEmployeeLeaveHistory(rows);
            } catch (err) {
                console.error("Failed to load employee leave history", err);
                if (!cancelled) setEmployeeLeaveHistory([]);
            } finally {
                if (!cancelled) setIsLoadingBalance(false);
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [isOpen, formData.employeeId]);

    const fetchDepartmentOptions = async () => {
        try {
            const [dbOptions, excluded] = await Promise.all([
                OptionService.getOptions('department'),
                OptionService.getExcludedDefaults('department'),
            ]);
            const merged = OptionService.mergeWithDynamicOptions(DEPARTMENT_OPTIONS_DEFAULT, dbOptions, excluded);
            setDynamicDepartmentOptions(merged);
        } catch (error) {
            console.error("Error fetching departments:", error);
            setDynamicDepartmentOptions(DEPARTMENT_OPTIONS_DEFAULT);
        }
    };

    const handleAddDepartment = async (label) => {
        try {
            await OptionService.addOption('department', label);
            await fetchDepartmentOptions();
            showToast(`Department "${label}" added successfully`, "success");
        } catch (err) {
            console.error("Error adding department:", err);
            showToast(err.response?.data?.message || "Failed to add department", "error");
        }
    };

    const handleDeleteDepartment = async (option) => {
        if (!option?.label || option.label === "-Select-") return;
        try {
            const dbOptions = await OptionService.getOptions('department');
            const toDelete = dbOptions.find((o) => o.label === option.label);
            if (toDelete) {
                await OptionService.deleteOption('department', toDelete._id);
            } else {
                await OptionService.excludeDefaultOption('department', option.label);
            }
            await fetchDepartmentOptions();
            showToast(`Department "${option.label}" deleted`, "success");
        } catch (err) {
            console.error("Error deleting department:", err);
            showToast("Failed to delete department", "error");
        }
    };

    const fetchReportingManagerOptions = async () => {
        try {
            const [dbOptions, excluded] = await Promise.all([
                OptionService.getOptions('reportingManager'),
                OptionService.getExcludedDefaults('reportingManager'),
            ]);
            const excludedSet = new Set((excluded || []).map(x => String(x).toLowerCase().trim()));
            const list = Array.isArray(dbOptions) ? dbOptions : [];
            const filtered = list.filter(o => !excludedSet.has(String(o.label || o.value).toLowerCase().trim()));
            const mapped = filtered.map((opt) => ({
                value: opt.value || opt.label,
                label: opt.label || opt.value,
                _id: opt._id,
            }));
            setDynamicReportingManagerOptions(mapped);
        } catch (error) {
            console.error("Error fetching reporting manager options:", error);
        }
    };

    const handleAddReportingManager = async (label) => {
        try {
            await OptionService.addOption('reportingManager', label);
            await fetchReportingManagerOptions();
            handleInputChange("reportingManager", label);
            showToast(`Reporting Manager "${label}" added`, "success");
        } catch (err) {
            console.error("Error adding reporting manager:", err);
            showToast(err.response?.data?.message || "Failed to add reporting manager", "error");
        }
    };

    const handleEditReportingManager = async (option, newLabel) => {
        try {
            let optionId = option?._id;
            if (!optionId) {
                const dbOptions = await OptionService.getOptions('reportingManager');
                const match = (dbOptions || []).find((o) => o.label === (option.label || option.value) || o.value === (option.value || option.label));
                optionId = match?._id;
            }
            if (optionId) {
                await OptionService.updateOption('reportingManager', optionId, newLabel);
            } else {
                await OptionService.addOption('reportingManager', newLabel);
            }
            if (formData.reportingManager === (option.value || option.label)) {
                handleInputChange("reportingManager", newLabel);
            }
            await fetchReportingManagerOptions();
            showToast(`Reporting Manager updated to "${newLabel}"`, "success");
        } catch (err) {
            console.error("Error updating reporting manager:", err);
            showToast(err.response?.data?.message || "Failed to update reporting manager", "error");
        }
    };

    const handleDeleteReportingManager = async (option) => {
        const optLabel = option?.label || option?.value;
        if (!optLabel || optLabel === "-Select-") return;
        try {
            let optionId = option?._id;
            if (!optionId) {
                const dbOptions = await OptionService.getOptions('reportingManager');
                const match = (dbOptions || []).find((o) => o.label === optLabel || o.value === optLabel);
                optionId = match?._id;
            }
            if (optionId) {
                await OptionService.deleteOption('reportingManager', optionId);
            } else {
                await OptionService.excludeDefaultOption('reportingManager', optLabel);
            }
            if (formData.reportingManager === (option.value || option.label)) {
                handleInputChange("reportingManager", "");
            }
            await fetchReportingManagerOptions();
            showToast(`Reporting Manager "${optLabel}" deleted`, "success");
        } catch (err) {
            console.error("Error deleting reporting manager:", err);
            showToast("Failed to delete reporting manager", "error");
        }
    };

    const fetchApprovalManagerOptions = async () => {
        try {
            const [dbOptions, excluded] = await Promise.all([
                OptionService.getOptions('approvalManager'),
                OptionService.getExcludedDefaults('approvalManager'),
            ]);
            const excludedSet = new Set((excluded || []).map(x => String(x).toLowerCase().trim()));
            const list = Array.isArray(dbOptions) ? dbOptions : [];
            const filtered = list.filter(o => !excludedSet.has(String(o.label || o.value).toLowerCase().trim()));
            const mapped = filtered.map((opt) => ({
                value: opt.value || opt.label,
                label: opt.label || opt.value,
                _id: opt._id,
            }));
            setDynamicApprovalManagerOptions(mapped);
            const defaultOpts = [
                { value: "Kailash", label: "Kailash (kailash@sonashi.ae)" },
                { value: "Mahesh", label: "Mahesh (mahesh@sonashi.ae)" },
            ];
            const existingVals = new Set(mapped.map(m => String(m.value).toLowerCase()));
            const combined = [...mapped];
            for (const d of defaultOpts) {
                if (!existingVals.has(d.value.toLowerCase()) && !excludedSet.has(d.value.toLowerCase())) {
                    combined.unshift(d);
                }
            }
            setDynamicApprovalManagerOptions(combined);
        } catch (error) {
            console.error("Error fetching approval manager options:", error);
        }
    };

    const handleAddApprovalManager = async (label) => {
        try {
            await OptionService.addOption('approvalManager', label);
            await fetchApprovalManagerOptions();
            showToast(`Approval Manager "${label}" added`, "success");
        } catch (err) {
            console.error("Error adding approval manager:", err);
            showToast(err.response?.data?.message || "Failed to add approval manager", "error");
        }
    };

    const handleEditApprovalManager = async (option, newLabel) => {
        try {
            let optionId = option?._id;
            if (!optionId) {
                const dbOptions = await OptionService.getOptions('approvalManager');
                const match = (dbOptions || []).find((o) => o.label === (option.label || option.value || option) || o.value === (option.value || option.label || option));
                optionId = match?._id;
            }
            if (optionId) {
                await OptionService.updateOption('approvalManager', optionId, newLabel);
            } else {
                await OptionService.addOption('approvalManager', newLabel);
            }
            await fetchApprovalManagerOptions();
            showToast(`Approval Manager updated to "${newLabel}"`, "success");
        } catch (err) {
            console.error("Error updating approval manager:", err);
            showToast(err.response?.data?.message || "Failed to update approval manager", "error");
        }
    };

    const handleDeleteApprovalManager = async (option) => {
        const optLabel = typeof option === "string" ? option : (option?.label || option?.value);
        if (!optLabel || optLabel === "-Select-") return;
        try {
            let optionId = option?._id;
            if (!optionId) {
                const dbOptions = await OptionService.getOptions('approvalManager');
                const match = (dbOptions || []).find((o) => o.label === optLabel || o.value === optLabel);
                optionId = match?._id;
            }
            if (optionId) {
                await OptionService.deleteOption('approvalManager', optionId);
            } else {
                await OptionService.excludeDefaultOption('approvalManager', optLabel);
            }
            await fetchApprovalManagerOptions();
            showToast(`Approval Manager "${optLabel}" deleted`, "success");
        } catch (err) {
            console.error("Error deleting approval manager:", err);
            showToast("Failed to delete approval manager", "error");
        }
    };

    // Update form data for regular users once employees (and /me) are loaded
    useEffect(() => {
        if (isOpen && employees.length > 0) {
            const r = String(userRole || "").toLowerCase();
            const isM = r === "admin" || r === "hr";

            if (initialEmployeeId || !isM) {
                const me = initialEmployeeId
                    ? employees.find(e => String(e._id) === String(initialEmployeeId) || String(e.employeeId) === String(initialEmployeeId))
                    : findLoggedInEmployeeRecord(employees, meProfile, localStorage.getItem("userId") || "");

                if (me) {
                    setFormData(prev => ({
                        ...prev,
                        employeeId: me._id,
                        employeeName: me.employeeName || me.name || "",
                        department: me.department || prev.department,
                        reportingManager: me.reportingManager || prev.reportingManager,
                        visaExpiryDate: me.visaExpiryDate ? new Date(me.visaExpiryDate).toISOString().split('T')[0] : ""
                    }));
                }
            }
        }
    }, [isOpen, employees, userRole, initialEmployeeId, meProfile]);

    const fetchEmployees = async () => {
        try {
            const data = await EmployeeService.getEmployeesList();
            const empList = Array.isArray(data) ? data : (data.employees || data.data || []);
            setEmployees(empList);
        } catch (error) {
            console.error("Error fetching employees:", error);
        }
    };

    if (!isOpen) return null;

    const handleBackdropClick = (e) => {
        // Do nothing on backdrop click as requested by user
    };

    const handleInputChange = (field, value) => {
        setFormData((prev) => ({ ...prev, [field]: value }));
        if (error) setError(""); // Clear error when user types
    };

    const handleEmployeeChange = (selectedOption) => {
        if (error) setError("");
        if (!selectedOption) {
            setFormData(prev => ({
                ...prev,
                employeeId: "",
                employeeName: "",
                department: "",
                reportingManager: ""
            }));
            return;
        }
        const selectedId = selectedOption.value;
        const selectedEmployee = employees.find(emp => emp._id === selectedId);

        console.log("SELECTED EMPLOYEE DATA:", selectedEmployee);

        setFormData((prev) => {
            const updated = {
                ...prev,
                employeeId: selectedId,
                employeeName: selectedEmployee ? (selectedEmployee.employeeName || selectedEmployee.name || "") : "",
                department: (selectedEmployee?.department || "").trim(),
                reportingManager: (selectedEmployee?.reportingManager || "").trim(),
                visaExpiryDate: selectedEmployee?.visaExpiryDate ? new Date(selectedEmployee.visaExpiryDate).toISOString().split('T')[0] : ""
            };
            console.log("UPDATED FORM STATE:", updated);
            return updated;
        });
    };

    const resetLeaveDateField = (fieldKey, event) => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        const formField = fieldKey === "start" ? "startDate" : "endDate";
        setFormData((prev) => ({ ...prev, [formField]: getResetValue(fieldKey) }));
        setDatePickerOpen(false);
    };

    const handleDateReset = () => {
        if (!datePickerField) return;
        resetLeaveDateField(datePickerField);
    };

    const handleDateSelect = (date) => {
        if (error) setError("");

        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const selected = new Date(date);
        selected.setHours(0, 0, 0, 0);

        if (leaveEntitlementType === 'New Leave' && selected < today) {
            setError("You can only select future dates (today or later).");
            return;
        }

        const selectedEmp = employees.find(e => e._id === formData.employeeId);
        if (selectedEmp && selectedEmp.doj) {
            const joiningDate = new Date(selectedEmp.doj);
            joiningDate.setHours(0, 0, 0, 0);
            if (selected < joiningDate) {
                setError(`Start date and End date cannot be before the Employee's Joining Date (${joiningDate.toLocaleDateString('en-GB')}).`);
                return;
            }
        }

        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, "0");
        const d = String(date.getDate()).padStart(2, "0");
        const value = `${y}-${m}-${d}`;
        setFormData((prev) => ({ ...prev, [datePickerField === "start" ? "startDate" : "endDate"]: value }));
        setDatePickerOpen(false);
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        if (!formData.employeeName || !formData.company || !formData.department || !formData.reportingManager || !formData.startDate || !formData.endDate || !formData.reason) {
            setError("Please fill in all required fields marked with *");
            return;
        }

        if (!formData.approvalManagers || formData.approvalManagers.length === 0) {
            setError("Please select at least one Approval Manager");
            return;
        }

        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const start = new Date(formData.startDate);
        const end = new Date(formData.endDate);
        start.setHours(0, 0, 0, 0);
        end.setHours(0, 0, 0, 0);

        if (leaveEntitlementType === 'New Leave' && (start < today || end < today)) {
            setError("Start date and End date must be in the future (today or later).");
            return;
        }

        const selectedEmp = employees.find(e => e._id === formData.employeeId);
        if (selectedEmp && selectedEmp.doj) {
            const joiningDate = new Date(selectedEmp.doj);
            joiningDate.setHours(0, 0, 0, 0);
            if (start < joiningDate || end < joiningDate) {
                setError(`Start date and End date cannot be before the Employee's Joining Date (${joiningDate.toLocaleDateString('en-GB')}).`);
                return;
            }
        }

        setError("");

        setIsSubmitting(true);
        try {
            const submissionData = {
                ...formData,
                approvalManagers: formData.approvalManagers,
                approvalManager: formData.approvalManagers[0] || "",
                requestAirfare: !!formData.requestAirfare, // From checkbox
                isPastLeave: leaveEntitlementType === 'Past Leave'
            };
            const result = await leaveRequestService.createLeaveRequest(submissionData);
            showToast("Leave request submitted successfully.", "success");
            onSubmit(result);
            onClose();

            const me = employees.find(e => String(e._id) === String(formData.employeeId) || String(e.employeeId) === String(formData.employeeId));
            setFormData({
                employeeId: isAdmin || isHR ? "" : (me ? me._id : loggedInUser.id),
                employeeName: isAdmin || isHR ? "" : (me ? me.employeeName : loggedInUser.username),
                company: "Sonashi",
                department: isAdmin || isHR ? "" : (me ? me.department : ""),
                reportingManager: isAdmin || isHR ? "" : (me ? me.reportingManager : ""),
                approvalManagers: [],
                approvalManager: "",
                approvalManagers: ["Kailash", "Mahesh"],
                approvalManager: "Kailash",
                leaveType: "Personal Leave",
                startDate: "",
                endDate: "",
                reason: "",
                requestAirfare: false
            });
        } catch (error) {
            console.error("Error creating leave request:", error);
            showToast(error.response?.data?.message || "Failed to submit leave request.", "error");
        } finally {
            setIsSubmitting(false);
        }
    };

    // Calculate History Logic (Same as View Template / Team Leave Entitlement)
    const selectedEmp = employees.find(e => e._id === formData.employeeId);
    // Full leave history for this employee only — never the year-filtered Leave Management table.
    const balanceLeaveSource = Array.isArray(employeeLeaveHistory) ? employeeLeaveHistory : [];
    const balancePreview = buildLeaveBalancePreview(selectedEmp, balanceLeaveSource, {
        startDate: formData.startDate,
        endDate: formData.endDate,
        fallbackMeBalance: !isManager && !initialEmployeeId ? meProfile?.leaveBalance : null,
        fallbackMeEntitlement: !isManager && !initialEmployeeId ? meProfile?.leaveEntitlement : null,
        fallbackMeTaken: !isManager && !initialEmployeeId ? meProfile?.leaveDaysTaken : null,
    });
    const leaveStats = balancePreview.stats || {
        entitlement: balancePreview.entitlement,
        totalTaken: balancePreview.totalTaken,
        balance: balancePreview.availableBalance ?? 0,
        expiredDays: 0,
    };
    const selectedEmpProfilePath = teamEmployeeProfilePath(selectedEmp);
    const employeeLeaves = selectedEmp
        ? getApprovedLeavesForEmployee(selectedEmp, balanceLeaveSource)
        : [];
    const years = buildLeaveHistoryYears(selectedEmp?.doj);
    const experienceLabel = selectedEmp
        ? (formatExperienceLabel(
            selectedEmp.doj,
            selectedEmp.totalYearsExperience,
            formData.startDate || new Date()
        ) || "N/A")
        : "N/A";

    const getYearlyLeaves = (year) => {
        return employeeLeaves.filter((req) => leaveBelongsToHistoryYear(req, year, selectedEmp?.doj));
    };

    const getYearlyTotal = (year) => {
        if (!leaveStats) return 0;
        const yearEnd = new Date(year, 11, 31);
        const takenStart = leaveStats.takenRangeStart
            ? new Date(leaveStats.takenRangeStart)
            : leaveStats.calculationStartDate
                ? new Date(leaveStats.calculationStartDate)
                : null;
        if (takenStart && yearEnd < takenStart) {
            return leaveStats.historicalYearTotals?.[year] ?? 0;
        }
        return leaveStats.yearTotals?.[year] ?? 0;
    };

    const handleYearClick = (year) => {
        if (selectedYearDetails?.year === year) {
            setSelectedYearDetails(null);
        } else {
            setSelectedYearDetails({
                year,
                leaves: getYearlyLeaves(year)
            });
        }
    };

    const getSelectedDaysCount = () => {
        if (!formData.startDate || !formData.endDate) return null;
        const s = new Date(formData.startDate);
        const e = new Date(formData.endDate);
        if (isNaN(s.getTime()) || isNaN(e.getTime())) return null;

        s.setHours(0, 0, 0, 0);
        e.setHours(0, 0, 0, 0);

        if (s > e) {
            return { error: "Start date must be before or equal to End date" };
        }

        const calendarDays = Math.round((e - s) / (1000 * 60 * 60 * 24)) + 1;

        let workingDays = 0;
        const tempDate = new Date(s);
        const holidaysSet = new Set(OFFICIAL_HOLIDAYS_2026 || []);

        while (tempDate <= e) {
            const day = tempDate.getDay();
            const y = tempDate.getFullYear();
            const m = String(tempDate.getMonth() + 1).padStart(2, '0');
            const d = String(tempDate.getDate()).padStart(2, '0');
            const dateStr = `${y}-${m}-${d}`;
            if (day !== 0 && day !== 6 && !holidaysSet.has(dateStr)) {
                workingDays++;
            }
            tempDate.setDate(tempDate.getDate() + 1);
        }

        return { calendarDays, workingDays };
    };

    const leaveTypeOptions = [
        { value: "Sick Leave", label: "Sick Leave" },
        { value: "Vacation", label: "Vacation" },
        { value: "Personal Leave", label: "Personal Leave" },
        { value: "Annual Leave", label: "Annual Leave" },
        { value: "Maternity/Paternity", label: "Maternity/Paternity" },
        { value: "Other", label: "Other" }
    ];

    const departmentOptions = dynamicDepartmentOptions;

    const employeeOptions = employeesForNativeSelect(employees, formData.employeeId).map((emp) => toSearchableEmployeeOption(emp));

    const reportingManagerOptions = [...dynamicReportingManagerOptions];
    const currentManager = (formData.reportingManager || "").trim();
    if (currentManager && !reportingManagerOptions.find(o => o.value === currentManager)) {
        reportingManagerOptions.unshift({ value: currentManager, label: currentManager });
    }

    const daysCount = getSelectedDaysCount();

    return (
        <div className="modal-backdrop" onClick={handleBackdropClick} style={{ zIndex: 100000 }}>
            <div className="leave-modal-container">
                <div className="leave-modal-header">
                    <h2 className="leave-modal-title">{leaveEntitlementType === 'New Leave' ? 'New Leave Request' : 'Past Leave Request'}</h2>
                    <button className="leave-modal-close" onClick={onClose}>&times;</button>
                </div>

                <div className="leave-modal-content" style={{ background: "#f8fafc" }}>
                    <form onSubmit={handleSubmit} className="leave-main-form">
                        <div className="leave-form-grid" style={{ display: "grid", gap: "20px" }}>
                            <div className="full-width" style={{ display: 'flex', gap: '12px', marginBottom: '8px' }}>
                                <button
                                    type="button"
                                    onClick={() => { setLeaveEntitlementType('New Leave'); setError(""); }}
                                    style={{
                                        flex: 1, padding: "10px", borderRadius: "8px", fontWeight: "600", fontSize: "14px",
                                        background: leaveEntitlementType === 'New Leave' ? "#0f172a" : "#f1f5f9",
                                        color: leaveEntitlementType === 'New Leave' ? "#fff" : "#475569",
                                        border: "none", cursor: "pointer", transition: "all 0.2s"
                                    }}
                                >
                                    New Leave
                                </button>
                                <button
                                    type="button"
                                    onClick={() => { setLeaveEntitlementType('Past Leave'); setError(""); setFormData(prev => ({ ...prev, requestAirfare: false })); }}
                                    style={{
                                        flex: 1, padding: "10px", borderRadius: "8px", fontWeight: "600", fontSize: "14px",
                                        background: leaveEntitlementType === 'Past Leave' ? "#0f172a" : "#f1f5f9",
                                        color: leaveEntitlementType === 'Past Leave' ? "#fff" : "#475569",
                                        border: "none", cursor: "pointer", transition: "all 0.2s"
                                    }}
                                >
                                    Past Leaves
                                </button>
                            </div>
                            <div className="full-width">
                                <label className="input-label" style={{ display: "block", marginBottom: "8px" }}>Employee *</label>
                                {isManager ? (
                                    <Select
                                        options={employeeOptions}
                                        value={employeeOptions.find(opt => opt.value === formData.employeeId) || null}
                                        onChange={handleEmployeeChange}
                                        placeholder="Search employee..."
                                        filterOption={filterReactSelectEmployeeOption}
                                        styles={{
                                            control: (base) => ({
                                                ...base,
                                                minHeight: '44px',
                                                borderRadius: '8px',
                                                borderColor: '#E2E8F0',
                                                boxShadow: 'none',
                                                '&:hover': { borderColor: '#CBD5E1' }
                                            }),
                                            menuPortal: base => ({ ...base, zIndex: 999999 })
                                        }}
                                        menuPortalTarget={document.body}
                                    />
                                ) : (
                                    <input type="text" className="input-field-input" value={formData.employeeName} disabled style={{ background: "#f8fafc" }} />
                                )}
                            </div>

                            {leaveEntitlementType === 'New Leave' && (selectedEmp || (!isManager && (balancePreview.hasBalance || isLoadingBalance))) && (
                                <div className="full-width" data-testid="current-leave-balance-banner">
                                    <div style={{
                                        background: "#eff6ff",
                                        border: "1px solid #bfdbfe",
                                        padding: "12px 16px",
                                        borderRadius: "10px",
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "space-between",
                                        flexWrap: "wrap",
                                        gap: "12px"
                                    }}>
                                        <div>
                                            <div style={{ fontSize: "12px", fontWeight: "700", color: "#1e40af", textTransform: "uppercase", letterSpacing: "0.02em" }}>
                                                Current Available Leave Balance
                                            </div>
                                            <div style={{ fontSize: "12px", color: "#475569", marginTop: "2px" }}>
                                                {isLoadingBalance
                                                    ? "Loading latest leave balance..."
                                                    : `Entitlement: ${formatDayUnitLabel(balancePreview.entitlement)} • Approved Taken: ${formatDayUnitLabel(balancePreview.totalTaken)}`}
                                            </div>
                                        </div>
                                        <div style={{ fontSize: "18px", fontWeight: "800", color: (balancePreview.availableBalance ?? 0) <= 0 ? "#dc2626" : "#1d4ed8" }}>
                                            {isLoadingBalance && !balancePreview.hasBalance
                                                ? "..."
                                                : formatDayUnitLabel(balancePreview.availableBalance ?? 0)}
                                        </div>
                                    </div>
                                </div>
                            )}

                            <div className="full-width">
                                <div className="form-row">
                                    <Dropdown
                                        label="Department"
                                        options={departmentOptions}
                                        value={formData.department}
                                        onChange={(e) => handleInputChange("department", e.target.value)}
                                        onAdd={handleAddDepartment}
                                        onDelete={handleDeleteDepartment}
                                        required
                                    />
                                    <ReportingManagerSelect
                                        label="Reporting Manager"
                                        placeholder="Select reporting manager"
                                        options={reportingManagerOptions}
                                        value={formData.reportingManager}
                                        onChange={(val) => handleInputChange("reportingManager", val)}
                                        onAdd={handleAddReportingManager}
                                        onEdit={handleEditReportingManager}
                                        onDelete={handleDeleteReportingManager}
                                        isManager={true}
                                        required
                                    />
                                </div>

                            </div>

                            <div className="full-width">
                                <div className="form-row" style={{ gridTemplateColumns: "1fr 1fr 1fr" }}>
                                    <div className="input-field">
                                        <label className="input-label" style={{ display: "block", marginBottom: "8px" }}>Joining Date</label>
                                        <input
                                            type="text"
                                            className="input-field-input"
                                            disabled
                                            value={selectedEmp?.doj ? new Date(selectedEmp.doj).toLocaleDateString('en-GB') : 'N/A'}
                                            style={{ background: "#f8fafc" }}
                                        />
                                    </div>
                                    <div className="input-field">
                                        <label className="input-label" style={{ display: "block", marginBottom: "8px" }}>Total Experience</label>
                                        <input
                                            type="text"
                                            className="input-field-input"
                                            disabled
                                            value={experienceLabel}
                                            style={{ background: "#f8fafc" }}
                                        />
                                    </div>
                                    <div className="input-field">
                                        <label className="input-label" style={{ display: "block", marginBottom: "8px" }}>Visa Expiry Date</label>
                                        {leaveEntitlementType === 'Past Leave' ? (
                                            <DateInput
                                                className="input-field-input"
                                                value={formData.visaExpiryDate || ""}
                                                onChange={(e) => handleInputChange("visaExpiryDate", e.target.value)}
                                            />
                                        ) : (
                                            <input
                                                type="text"
                                                className="input-field-input"
                                                disabled
                                                value={formData.visaExpiryDate ? new Date(formData.visaExpiryDate).toLocaleDateString('en-GB') : 'Not Set'}
                                                style={{ background: "#f8fafc" }}
                                            />
                                        )}
                                    </div>
                                </div>
                            </div>

                            <div className="full-width">
                                <Dropdown
                                    label="Leave Type"
                                    options={leaveTypeOptions}
                                    value={formData.leaveType}
                                    onChange={(e) => handleInputChange("leaveType", e.target.value)}
                                    required
                                    style={{ maxWidth: "50%" }}
                                />
                            </div>

                            <div className="full-width">
                                <div className="form-row">
                                    <div className="input-field">
                                        <label className="input-label">Start Date *</label>
                                        <div className="input-container date-input-group-wrap" onClick={() => { setDatePickerField("start"); setDatePickerOpen(true); }}>
                                            <input type="text" className="input-field-input" readOnly value={formData.startDate} placeholder="Start date" />
                                            <img src={calendarIcon} alt="" width="16" />
                                            <button type="button" className="date-reset-btn" title="Reset date" onClick={(event) => resetLeaveDateField("start", event)}>Reset</button>
                                        </div>
                                    </div>
                                    <div className="input-field">
                                        <label className="input-label">End Date *</label>
                                        <div className="input-container date-input-group-wrap" onClick={() => { setDatePickerField("end"); setDatePickerOpen(true); }}>
                                            <input type="text" className="input-field-input" readOnly value={formData.endDate} placeholder="End date" />
                                            <img src={calendarIcon} alt="" width="16" />
                                            <button type="button" className="date-reset-btn" title="Reset date" onClick={(event) => resetLeaveDateField("end", event)}>Reset</button>
                                        </div>
                                    </div>
                                </div>
                            </div>

                            {daysCount && leaveEntitlementType === 'New Leave' && (
                                <div className="full-width" style={{ marginTop: "-8px" }}>
                                    {daysCount.error ? (
                                        <div style={{ color: "#ef4444", fontSize: "13px", fontWeight: "600", display: "flex", alignItems: "center", gap: "6px" }}>
                                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>
                                            {daysCount.error}
                                        </div>
                                    ) : (
                                        <div style={{
                                            background: "#f0f9ff",
                                            border: "1px solid #bae6fd",
                                            padding: "12px 16px",
                                            borderRadius: "10px",
                                            display: "flex",
                                            alignItems: "center",
                                            justifyContent: "space-between",
                                            flexWrap: "wrap",
                                            gap: "12px"
                                        }}>
                                            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#0284c7" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                                    <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
                                                    <line x1="16" y1="2" x2="16" y2="6"></line>
                                                    <line x1="8" y1="2" x2="8" y2="6"></line>
                                                    <line x1="3" y1="10" x2="21" y2="10"></line>
                                                </svg>
                                                <span style={{ fontSize: "14px", fontWeight: "700", color: "#0369a1" }}>Leave Balance Preview:</span>
                                            </div>
                                            <div style={{ display: "flex", gap: "16px", flexWrap: "wrap" }}>
                                                <div style={{ textAlign: "right" }}>
                                                    <div style={{ fontSize: "11px", color: "#0369a1", fontWeight: "600", textTransform: "uppercase" }}>Current Available</div>
                                                    <div style={{ fontSize: "16px", fontWeight: "800", color: "#0284c7" }}>
                                                        {formatDayUnitLabel(balancePreview.availableBalance ?? 0)}
                                                    </div>
                                                </div>
                                                <div style={{ borderLeft: "1px solid #bae6fd" }} />
                                                <div style={{ textAlign: "right" }}>
                                                    <div style={{ fontSize: "11px", color: "#0369a1", fontWeight: "600", textTransform: "uppercase" }}>Requested Leave</div>
                                                    <div style={{ fontSize: "16px", fontWeight: "800", color: "#0284c7" }}>
                                                        {formatDayUnitLabel(balancePreview.requestedDays ?? daysCount.calendarDays)}
                                                    </div>
                                                </div>
                                                <div style={{ borderLeft: "1px solid #bae6fd" }} />
                                                <div style={{ textAlign: "right" }}>
                                                    <div style={{ fontSize: "11px", color: "#0369a1", fontWeight: "600", textTransform: "uppercase" }}>Remaining After Request</div>
                                                    <div style={{ fontSize: "16px", fontWeight: "800", color: (balancePreview.remainingBalance ?? 0) < 0 ? "#dc2626" : "#0284c7" }}>
                                                        {formatDayUnitLabel(balancePreview.remainingBalance ?? (leaveStats.balance - (balancePreview.requestedDays ?? daysCount.calendarDays)))}
                                                    </div>
                                                </div>
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )}

                            <div className="full-width">
                                <ApprovalManagerSelect
                                    value={formData.approvalManagers}
                                    onChange={(val) => handleInputChange("approvalManagers", val)}
                                    options={dynamicApprovalManagerOptions}
                                    onAdd={handleAddApprovalManager}
                                    onEdit={handleEditApprovalManager}
                                    onDelete={handleDeleteApprovalManager}
                                    isManager={true}
                                    disabled={false}
                                    required
                                />
                            </div>

                            <div className="full-width">
                                <InputField label="Reason *" placeholder="Reason for leave" value={formData.reason} onChange={(e) => handleInputChange("reason", e.target.value)} />
                            </div>

                            <div className="full-width animated-ticket-container">
                                <label className="ticket-label-title">
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M22 2L2 22" /><path d="M17 2l5 5" /><path d="M2 12l5 5" /><path d="M7 17l-5 5" /><path d="M12 12l5-5" /><path d="M17 7l5 5v5" /><path d="M2 12l10-10" />
                                    </svg>
                                    Ticket Type
                                </label>
                                <div className="ticket-cards-wrapper">
                                    {/* Company Ticket Card */}
                                    <div
                                        className={`ticket-card company-ticket ${formData.requestAirfare || (!isAdmin && leaveStats.airfareAvailable) ? 'selected' : ''} ${!isAdmin ? 'readonly' : ''}`}
                                        onClick={() => isAdmin && handleInputChange("requestAirfare", true)}
                                    >
                                        <div className="ticket-card-icon">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                                <path d="M17.8 19.2L16 11l3.5-3.5C21 6 21 4.5 19.5 3c-1.5-1.5-3-1.5-4.5.5L11.5 7 3.3 5.2c-.9-.2-1.7.4-1.5 1.3l1.4 4.7 5.7 2.9-2.9 5.7-4.7-1.4c-.9-.2-1.5.6-1.3 1.5L2 22l8.2-1.8 5.7 2.9 2.9-5.7-1-.2z" />
                                            </svg>
                                        </div>
                                        <div className="ticket-card-title">Company Ticket</div>
                                        <div className="ticket-card-desc">Travel expenses fully sponsored and arranged by the company.</div>
                                    </div>

                                    {/* Personal Ticket Card */}
                                    <div
                                        className={`ticket-card personal-ticket ${(!formData.requestAirfare && isAdmin) || (!isAdmin && !leaveStats.airfareAvailable) ? 'selected' : ''} ${!isAdmin ? 'readonly' : ''}`}
                                        onClick={() => isAdmin && handleInputChange("requestAirfare", false)}
                                    >
                                        <div className="ticket-card-icon">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                                <rect x="2" y="4" width="20" height="16" rx="2" ry="2" />
                                                <line x1="12" y1="4" x2="12" y2="20" />
                                                <line x1="2" y1="12" x2="22" y2="12" />
                                            </svg>
                                        </div>
                                        <div className="ticket-card-title">Personal Ticket</div>
                                        <div className="ticket-card-desc">Travel expenses paid by the employee (self-expense / own ticket).</div>
                                    </div>
                                </div>
                            </div>
                        </div>

                        {error && (
                            <div style={{
                                margin: "16px 0",
                                padding: "12px 16px",
                                background: "#fef2f2",
                                border: "1px solid #fecaca",
                                borderRadius: "8px",
                                color: "#991b1b",
                                fontSize: "13px",
                                fontWeight: "600",
                                display: "flex",
                                alignItems: "center",
                                gap: "8px"
                            }}>
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>
                                {error}
                            </div>
                        )}

                        <div className="leave-modal-footer" style={{ padding: "0", border: "none", marginTop: "12px" }}>
                            <button type="button" className="leave-btn-secondary" onClick={onClose} style={{ flex: 1 }}>Cancel</button>
                            <button type="submit" className="leave-btn-primary" disabled={isSubmitting} style={{ flex: 2 }}>
                                {isSubmitting ? "Submitting..." : "Submit"}
                            </button>
                        </div>
                    </form>

                    {/* Employee Leave Overview Section - Now neatly UNDER the fields */}
                    {selectedEmp ? (
                        <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
                            {leaveEntitlementType === 'New Leave' && (
                                <div style={{ background: "#fff", padding: "24px", borderRadius: "16px", border: "1px solid #e2e8f0" }}>
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", marginBottom: "20px", flexWrap: "wrap" }}>
                                        <h3 style={{ fontSize: "16px", fontWeight: "700", margin: 0, color: "#0f172a" }}>Employee Leave Summary</h3>
                                        {selectedEmpProfilePath && (
                                            <Link
                                                to={selectedEmpProfilePath}
                                                onClick={() => onClose?.()}
                                                style={{ fontSize: "13px", fontWeight: "600", color: "#1d4ed8", textDecoration: "none" }}
                                                title="Open employee profile in Team Management"
                                            >
                                                {selectedEmp.employeeName}
                                            </Link>
                                        )}
                                    </div>
                                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(100px, 1fr))", gap: "12px" }}>
                                        <div style={{ padding: "12px", background: "#f0fdf4", borderRadius: "12px", border: "1px solid #bbf7d0", textAlign: "center" }}>
                                            <div style={{ fontSize: "10px", color: "#166534", fontWeight: "700", textTransform: "uppercase", marginBottom: "4px" }}>Entitlement</div>
                                            <div style={{ fontSize: "16px", fontWeight: "800", color: "#14532d" }}>{leaveStats.entitlement} Days</div>
                                        </div>
                                        <div style={{ padding: "12px", background: "#fef2f2", borderRadius: "12px", border: "1px solid #fecaca", textAlign: "center" }}>
                                            <div style={{ fontSize: "10px", color: "#991b1b", fontWeight: "700", textTransform: "uppercase", marginBottom: "4px" }}>Total Leave Taken</div>
                                            <div style={{ fontSize: "16px", fontWeight: "800", color: "#7f1d1d" }}>{leaveStats.totalTaken} Days</div>
                                            <div style={{ fontSize: "9px", color: "#9ca3af", marginTop: "4px" }}>
                                                {leaveStats.rollingFiveYear
                                                    ? `${new Date(leaveStats.rollingWindowStart).toLocaleDateString("en-GB")} → ${new Date(leaveStats.rollingWindowEnd).toLocaleDateString("en-GB")}`
                                                    : selectedEmp?.doj
                                                        ? `${new Date(selectedEmp.doj).toLocaleDateString("en-GB")} → today`
                                                        : "From DOJ to today"}
                                            </div>
                                        </div>
                                        <div style={{ padding: "12px", background: "#fff7ed", borderRadius: "12px", border: "1px solid #fed7aa", textAlign: "center" }}>
                                            <div style={{ fontSize: "10px", color: "#9a3412", fontWeight: "700", textTransform: "uppercase", marginBottom: "4px" }}>Expired</div>
                                            <div style={{ fontSize: "16px", fontWeight: "800", color: "#7c2d12" }}>{leaveStats.expiredDays} Days</div>
                                        </div>
                                        <div style={{ padding: "12px", background: "#eff6ff", borderRadius: "12px", border: "1px solid #bfdbfe", textAlign: "center" }}>
                                            <div style={{ fontSize: "10px", color: "#1e40af", fontWeight: "700", textTransform: "uppercase", marginBottom: "4px" }}>Available</div>
                                            <div style={{ fontSize: "16px", fontWeight: "800", color: "#1e3a8a" }}>{leaveStats.balance} Days</div>
                                        </div>
                                        <div style={{ padding: "12px", background: "#f3e8ff", borderRadius: "12px", border: "1px solid #d8b4fe", textAlign: "center" }}>
                                            <div style={{ fontSize: "10px", color: "#6b21a8", fontWeight: "700", textTransform: "uppercase", marginBottom: "4px" }}>Experience</div>
                                            <div style={{ fontSize: "16px", fontWeight: "800", color: "#581c87" }}>
                                                {experienceLabel}
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            )}

                            {leaveEntitlementType === 'New Leave' && (
                                <div style={{ background: "#fff", borderRadius: "16px", border: "1px solid #e2e8f0", overflow: "hidden" }}>
                                    <div style={{ padding: "16px 24px", borderBottom: "1px solid #f1f5f9", background: "#f8fafc" }}>
                                        <h3 style={{ fontSize: "15px", fontWeight: "700", margin: 0 }}>Leave History</h3>
                                    </div>
                                    <div style={{ overflowX: "auto" }}>
                                        <table style={{ width: "100%", borderCollapse: "collapse", minWidth: "400px" }}>
                                            <thead>
                                                <tr style={{ background: "#f8fafc" }}>
                                                    <th style={{ textAlign: "left", padding: "12px 24px", fontSize: "12px", color: "#64748b" }}>YEAR</th>
                                                    <th style={{ textAlign: "right", padding: "12px 24px", fontSize: "12px", color: "#64748b" }}>TAKEN</th>
                                                    <th style={{ textAlign: "right", padding: "12px 24px", fontSize: "12px", color: "#64748b" }}>STATUS</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {years.map(year => {
                                                    const total = getYearlyTotal(year);
                                                    const isSelected = selectedYearDetails?.year === year;
                                                    return (
                                                        <React.Fragment key={year}>
                                                            <tr
                                                                style={{
                                                                    borderBottom: "1px solid #f1f5f9",
                                                                    cursor: "pointer",
                                                                    background: isSelected ? "#f8fafc" : "transparent"
                                                                }}
                                                                onClick={() => handleYearClick(year)}
                                                            >
                                                                <td style={{ padding: "14px 24px", fontSize: "14px", fontWeight: "600", color: "#334155" }}>{year}</td>
                                                                <td style={{ padding: "14px 24px", fontSize: "14px", textAlign: "right", color: "#2563eb", fontWeight: "700", textDecoration: "underline" }}>
                                                                    {total} Days
                                                                </td>
                                                                <td style={{ padding: "14px 24px", textAlign: "right" }}>
                                                                    <span style={{
                                                                        padding: "4px 10px",
                                                                        borderRadius: "6px",
                                                                        fontSize: "11px",
                                                                        fontWeight: "700",
                                                                        background: total > 30 ? "#fef2f2" : "#f0fdf4",
                                                                        color: total > 30 ? "#ef4444" : "#16a34a"
                                                                    }}>
                                                                        {total > 30 ? "EXCEEDED" : "WITHIN LIMIT"}
                                                                    </span>
                                                                </td>
                                                            </tr>
                                                            {isSelected && (
                                                                <tr>
                                                                    <td colSpan="3" style={{ padding: "0" }}>
                                                                        <div style={{ background: "#f8fafc", padding: "16px 24px", borderBottom: "1px solid #e2e8f0" }}>
                                                                            <div style={{ fontSize: "12px", fontWeight: "700", color: "#64748b", marginBottom: "12px", textTransform: "uppercase" }}>
                                                                                Leave Details for {year}
                                                                            </div>
                                                                            {selectedYearDetails.leaves.length > 0 ? (
                                                                                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                                                                                    {selectedYearDetails.leaves.map((req, idx) => (
                                                                                        <div key={req._id || idx} style={{
                                                                                            background: "#fff",
                                                                                            padding: "12px",
                                                                                            borderRadius: "8px",
                                                                                            border: "1px solid #e2e8f0",
                                                                                            display: "flex",
                                                                                            justifyContent: "space-between",
                                                                                            alignItems: "center"
                                                                                        }}>
                                                                                            <div>
                                                                                                {onEditLeave ? (
                                                                                                    <button
                                                                                                        type="button"
                                                                                                        onClick={() => onEditLeave(req)}
                                                                                                        title="Click to edit this leave"
                                                                                                        style={{
                                                                                                            fontSize: "13px",
                                                                                                            fontWeight: "600",
                                                                                                            color: "#2563eb",
                                                                                                            background: "none",
                                                                                                            border: "none",
                                                                                                            padding: 0,
                                                                                                            cursor: "pointer",
                                                                                                            textDecoration: "underline",
                                                                                                            textAlign: "left",
                                                                                                        }}
                                                                                                    >
                                                                                                        {new Date(req.startDate).toLocaleDateString('en-GB')} - {new Date(req.endDate).toLocaleDateString('en-GB')}
                                                                                                    </button>
                                                                                                ) : (
                                                                                                    <div style={{ fontSize: "13px", fontWeight: "600", color: "#0f172a" }}>
                                                                                                        {new Date(req.startDate).toLocaleDateString('en-GB')} - {new Date(req.endDate).toLocaleDateString('en-GB')}
                                                                                                    </div>
                                                                                                )}
                                                                                                <div style={{ fontSize: "11px", color: "#64748b" }}>
                                                                                                    {req.leaveType} • {calculateLeaveDays(req.startDate, req.endDate, req.leaveDays) || 0} Days
                                                                                                </div>
                                                                                            </div>
                                                                                            <div style={{ textAlign: "right" }}>
                                                                                                <div style={{ fontSize: "10px", fontWeight: "700", color: "#64748b" }}>TICKET</div>
                                                                                                <div style={{
                                                                                                    fontSize: "11px",
                                                                                                    fontWeight: "700",
                                                                                                    color: req.requestAirfare ? "#15803d" : "#9a3412"
                                                                                                }}>
                                                                                                    {req.requestAirfare ? "COMPANY TICKET" : "PERSONAL TICKET"}
                                                                                                </div>
                                                                                            </div>
                                                                                        </div>
                                                                                    ))}
                                                                                </div>
                                                                            ) : (
                                                                                <div style={{ fontSize: "13px", color: "#94a3b8", fontStyle: "italic" }}>No approved leaves found for this year.</div>
                                                                            )}
                                                                        </div>
                                                                    </td>
                                                                </tr>
                                                            )}
                                                        </React.Fragment>
                                                    );
                                                })}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>
                            )}
                        </div>
                    ) : (
                        <div style={{ padding: "40px", background: "#fff", borderRadius: "16px", border: "1px dashed #cbd5e1", textAlign: "center", color: "#94a3b8" }}>
                            Select an employee to view their leave history and balance summary.
                        </div>
                    )}
                </div>
            </div>

            <DatePickerModal
                isOpen={datePickerOpen}
                onClose={() => setDatePickerOpen(false)}
                onSelectDate={handleDateSelect}
                onReset={handleDateReset}
                selectedDate={datePickerField === "start" ? formData.startDate : formData.endDate}
            />
        </div>
    );
}

export default AddLeaveRequestModal;
