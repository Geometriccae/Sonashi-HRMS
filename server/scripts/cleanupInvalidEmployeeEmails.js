/**
 * Safe Employee Master Invalid Email Cleanup Script.
 *
 * Usage:
 *   Dry-run (default, read-only, generates report only):
 *     node server/scripts/cleanupInvalidEmployeeEmails.js
 *
 *   Apply cleanup (creates timestamped backup first, then unsets ONLY invalid emailId):
 *     node server/scripts/cleanupInvalidEmployeeEmails.js --apply
 */

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const Employee = require('../models/Employee');
const { findInvalidEmployeeEmails } = require('../utils/employeeEmailCleanup');

async function main() {
  const apply = process.argv.includes('--apply');
  if (!process.env.MONGO_URI) {
    throw new Error('MONGO_URI is not set in server/.env');
  }

  await mongoose.connect(process.env.MONGO_URI);
  console.log('Connected to MongoDB');

  const employees = await Employee.find({}, '_id employeeId employeeName emailId').lean();
  const report = findInvalidEmployeeEmails(employees);

  const scratchDir = path.resolve(__dirname, '../scratch');
  if (!fs.existsSync(scratchDir)) {
    fs.mkdirSync(scratchDir, { recursive: true });
  }

  const reportPath = path.join(scratchDir, 'invalid_employee_emails_report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');

  console.log(`Scanned: ${report.totalScanned} | Valid: ${report.validCount} | Empty: ${report.emptyCount} | Invalid: ${report.invalidCount}`);
  console.log(`Report saved to: ${reportPath}`);

  if (!apply) {
    console.log('DRY-RUN complete. No database records were modified. Re-run with --apply after reviewing the report.');
    await mongoose.disconnect();
    return;
  }

  if (report.invalidRecords.length === 0) {
    console.log('No invalid email records to clean up.');
    await mongoose.disconnect();
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(scratchDir, `employee_email_backup_${stamp}.json`);
  fs.writeFileSync(backupPath, JSON.stringify(report.invalidRecords, null, 2), 'utf8');
  console.log(`Backup written to: ${backupPath}`);

  const ids = report.invalidRecords.map((r) => r._id);
  const res = await Employee.updateMany(
    { _id: { $in: ids } },
    { $unset: { emailId: 1 } }
  );

  console.log(`Cleanup applied: matched=${res.matchedCount}, modified=${res.modifiedCount}`);
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error('Cleanup failed:', err?.message || err);
  process.exit(1);
});
