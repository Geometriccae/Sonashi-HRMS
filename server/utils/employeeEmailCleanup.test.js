const { describe, it } = require('node:test');
const assert = require('node:assert');
const { classifyEmployeeEmail, findInvalidEmployeeEmails } = require('./employeeEmailCleanup');

describe('Employee Master Email Cleanup Classifier', () => {
  it('preserves genuine emails including those containing numbers', () => {
    assert.strictEqual(classifyEmployeeEmail('rahul123@sonashi.ae').status, 'valid');
    assert.strictEqual(classifyEmployeeEmail('sales02@gmail.com').status, 'valid');
    assert.strictEqual(classifyEmployeeEmail('melvin.thomas95@company.co.uk').status, 'valid');
  });

  it('flags placeholder emails, malformed emails, numbers, and informational text', () => {
    assert.strictEqual(classifyEmployeeEmail('idmo-001@import.hrms.placeholder').status, 'invalid');
    assert.strictEqual(classifyEmployeeEmail('Not provided').status, 'invalid');
    assert.strictEqual(classifyEmployeeEmail('N/A').status, 'invalid');
    assert.strictEqual(classifyEmployeeEmail('0501234567').status, 'invalid');
    assert.strictEqual(classifyEmployeeEmail('john doe@sonashi.ae').status, 'invalid');
    assert.strictEqual(classifyEmployeeEmail('invalid-email').status, 'invalid');
    assert.strictEqual(classifyEmployeeEmail('test@example.com').status, 'invalid');
  });

  it('handles empty/null values without flagging them as invalid', () => {
    assert.strictEqual(classifyEmployeeEmail('').status, 'empty');
    assert.strictEqual(classifyEmployeeEmail(null).status, 'empty');
  });

  it('generates accurate summary report without mutating input records', () => {
    const sample = [
      { _id: '1', employeeId: 'IDMO-1', employeeName: 'Alice', emailId: 'alice99@sonashi.ae' },
      { _id: '2', employeeId: 'IDMO-2', employeeName: 'Bob', emailId: 'bob@import.hrms.placeholder' },
      { _id: '3', employeeId: 'IDMO-3', employeeName: 'Charlie', emailId: 'Not provided' },
      { _id: '4', employeeId: 'IDMO-4', employeeName: 'Dave', emailId: '' },
    ];
    const report = findInvalidEmployeeEmails(sample);
    assert.strictEqual(report.totalScanned, 4);
    assert.strictEqual(report.validCount, 1);
    assert.strictEqual(report.emptyCount, 1);
    assert.strictEqual(report.invalidCount, 2);
    assert.strictEqual(report.invalidRecords[0].employeeId, 'IDMO-2');
    assert.strictEqual(report.invalidRecords[1].employeeId, 'IDMO-3');
  });
});
