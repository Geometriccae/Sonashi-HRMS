const mongoose = require('mongoose');

const managerRecipientSchema = new mongoose.Schema(
    {
        managerName: { type: String, required: true, trim: true },
        email: { type: String, required: true, trim: true, lowercase: true },
        employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
        employeeCode: { type: String, default: '', trim: true },
        department: { type: String, default: '', trim: true },
        active: { type: Boolean, default: true },
        notes: { type: String, default: '', trim: true },
    },
    { _id: true }
);

const additionalHrRecipientSchema = new mongoose.Schema(
    {
        label: { type: String, default: 'HR Recipient', trim: true },
        email: { type: String, required: true, trim: true, lowercase: true },
        active: { type: Boolean, default: true },
    },
    { _id: true }
);

const emailNotificationSettingsSchema = new mongoose.Schema(
    {
        key: { type: String, default: 'default', unique: true },
        managers: {
            type: [managerRecipientSchema],
            default: [],
        },
        additionalHrEmails: {
            type: [additionalHrRecipientSchema],
            default: [],
        },
        hrOverrideEnabled: { type: Boolean, default: false },
        hrOverrideEmail: { type: String, default: '', trim: true, lowercase: true },
        hrEmail: { type: String, default: '', trim: true, lowercase: true },
        backendUrl: { type: String, default: '', trim: true },
        frontendUrl: { type: String, default: '', trim: true },
        workflows: {
            leaveRequestSubmitted: { type: Boolean, default: true },
            managerApprovalNotification: { type: Boolean, default: true },
            hrLeaveRequestNotification: { type: Boolean, default: true },
            leaveApprovedNotification: { type: Boolean, default: true },
            leaveRejectedNotification: { type: Boolean, default: true },
            leaveReminderNotification: { type: Boolean, default: true },
        },
        updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true }
);

module.exports = mongoose.model('EmailNotificationSettings', emailNotificationSettingsSchema);
