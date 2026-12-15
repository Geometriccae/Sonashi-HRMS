const mongoose = require('mongoose');

const emailDeliveryLogSchema = new mongoose.Schema(
    {
        leaveRequestId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'LeaveRequest',
            default: null,
            index: true,
        },
        leaveRef: { type: String, default: '', index: true },
        employeeName: { type: String, default: '', trim: true },
        employeeId: { type: String, default: '', trim: true },
        notificationType: {
            type: String,
            required: true,
            trim: true,
            index: true,
        },
        workflowEvent: {
            type: String,
            default: '',
            trim: true,
            index: true,
        },
        recipientEmail: {
            type: String,
            required: true,
            trim: true,
            lowercase: true,
            index: true,
        },
        recipientName: { type: String, default: '', trim: true },
        recipientRole: { type: String, default: '', trim: true },
        subject: { type: String, default: '' },
        deliveryStatus: {
            type: String,
            enum: ['Sent', 'Failed', 'Pending'],
            default: 'Pending',
            index: true,
        },
        messageId: { type: String, default: '' },
        smtpResponse: { type: String, default: '' },
        failureReason: { type: String, default: '' },
        retryStatus: {
            type: String,
            enum: ['None', 'Retried', 'Succeeded', 'Failed'],
            default: 'None',
        },
        retryCount: { type: Number, default: 0 },
        lastRetryAt: { type: Date, default: null },
        retriedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        dedupeKey: { type: String, default: '', index: true },
        retryPayload: {
            from: { type: String, default: '' },
            subject: { type: String, default: '' },
            html: { type: String, default: '' },
            managerName: { type: String, default: '' },
            actionToken: { type: String, default: '' },
        },
        sentAt: { type: Date, default: null, index: true },
    },
    { timestamps: true }
);

emailDeliveryLogSchema.index({ createdAt: -1, deliveryStatus: 1 });
emailDeliveryLogSchema.index({ dedupeKey: 1, deliveryStatus: 1 });

module.exports = mongoose.model('EmailDeliveryLog', emailDeliveryLogSchema);
