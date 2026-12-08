const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { resolveOnVacationExpectedReturn } = require('./hrNotificationService');

describe('hrNotificationService.resolveOnVacationExpectedReturn', () => {
  it('ignores stale firstWorkingDay/returnDate before DOJ or current trip travellingDate and uses leaveEndDate', () => {
    const emp = {
      _id: 'emp-sainul',
      employeeId: 'IDMM-166',
      employeeName: 'SAINUL HABID',
      doj: new Date('2024-04-03T00:00:00.000Z'),
      travellingDate: new Date('2026-04-30T00:00:00.000Z'),
      leaveEndDate: new Date('2026-12-31T00:00:00.000Z'),
      returnDate: new Date('2024-02-02T00:00:00.000Z'),
      firstWorkingDay: new Date('2024-02-02T00:00:00.000Z'),
    };
    const today = new Date('2026-12-04T00:00:00.000Z');
    const resolved = resolveOnVacationExpectedReturn(emp, [], today);
    assert.equal(new Date(resolved).toISOString().slice(0, 10), '2026-12-31');
  });

  it('ignores stale previous-trip firstWorkingDay when active leave defines current return date', () => {
    const emp = {
      _id: 'emp-2',
      employeeId: 'IDMM-200',
      doj: new Date('2023-01-01T00:00:00.000Z'),
      travellingDate: new Date('2026-10-01T00:00:00.000Z'),
      leaveEndDate: null,
      firstWorkingDay: new Date('2025-05-10T00:00:00.000Z'),
    };
    const leaves = [
      {
        _id: 'leave-1',
        employeeRecordId: 'emp-2',
        startDate: new Date('2026-10-01T00:00:00.000Z'),
        travellingDate: new Date('2026-10-01T00:00:00.000Z'),
        endDate: new Date('2026-12-20T00:00:00.000Z'),
        status: 'Approved',
      },
    ];
    const today = new Date('2026-12-04T00:00:00.000Z');
    const resolved = resolveOnVacationExpectedReturn(emp, leaves, today);
    assert.equal(new Date(resolved).toISOString().slice(0, 10), '2026-12-20');
  });

  it('falls back to valid firstWorkingDay when no leaveEndDate exists and date >= tripStart', () => {
    const emp = {
      _id: 'emp-3',
      employeeId: 'IDMM-201',
      doj: new Date('2024-01-01T00:00:00.000Z'),
      travellingDate: new Date('2026-11-01T00:00:00.000Z'),
      firstWorkingDay: new Date('2026-11-25T00:00:00.000Z'),
    };
    const today = new Date('2026-12-04T00:00:00.000Z');
    const resolved = resolveOnVacationExpectedReturn(emp, [], today);
    assert.equal(new Date(resolved).toISOString().slice(0, 10), '2026-11-25');
  });

  it('returns null instead of a stale pre-DOJ date when no valid current return date exists', () => {
    const emp = {
      _id: 'emp-4',
      employeeId: 'IDMM-202',
      doj: new Date('2024-04-03T00:00:00.000Z'),
      travellingDate: new Date('2026-04-30T00:00:00.000Z'),
      firstWorkingDay: new Date('2024-02-02T00:00:00.000Z'),
    };
    const today = new Date('2026-12-04T00:00:00.000Z');
    const resolved = resolveOnVacationExpectedReturn(emp, [], today);
    assert.equal(resolved, null);
  });
});
