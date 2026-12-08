/**
 * Safe Employee Master Email Classifier & Cleanup Helpers.
 *
 * Identifies placeholder emails, malformed addresses, informational text,
 * and non-email numeric strings while preserving genuine email addresses
 * (including valid emails that contain numbers).
 */

const STRICT_EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

const PLACEHOLDER_HOST_PATTERNS = [
  /@import\.hrms\.placeholder$/i,
  /@placeholder\./i,
  /@example\.(com|org|net)$/i,
  /@test\.(com|local)$/i,
  /@dummy\./i,
  /@invalid\./i,
  /@noemail\./i,
];

const PLACEHOLDER_LOCAL_PARTS = new Set([
  'na',
  'n/a',
  'nil',
  'none',
  'null',
  'noemail',
  'no-email',
  'no_email',
  'placeholder',
  'dummy',
  'sample',
  'test',
  'temp',
  'unknown',
]);

const INFORMATIONAL_TEXT_RE = /^(n\/?a|na|none|nil|null|not\s+provided|not\s+available|no\s+email|pending|tbd|unknown|-+|_+|\.+)$/i;

/**
 * Classifies a raw employee emailId value.
 * @param {string|null|undefined} rawEmail
 * @returns {{ status: 'empty'|'valid'|'invalid', reason: string|null, normalized: string }}
 */
function classifyEmployeeEmail(rawEmail) {
  if (rawEmail == null) {
    return { status: 'empty', reason: null, normalized: '' };
  }

  const trimmed = String(rawEmail).trim();
  if (!trimmed) {
    return { status: 'empty', reason: null, normalized: '' };
  }

  const lower = trimmed.toLowerCase();

  if (INFORMATIONAL_TEXT_RE.test(lower)) {
    return { status: 'invalid', reason: 'informational_text', normalized: trimmed };
  }

  if (/^\+?\d[\d\s\-()]{3,}$/.test(trimmed)) {
    return { status: 'invalid', reason: 'numeric_or_phone_value', normalized: trimmed };
  }

  if (/\s/.test(trimmed)) {
    return { status: 'invalid', reason: 'contains_whitespace_or_text', normalized: trimmed };
  }

  if (PLACEHOLDER_HOST_PATTERNS.some((re) => re.test(lower))) {
    return { status: 'invalid', reason: 'placeholder_domain', normalized: trimmed };
  }

  if (trimmed.includes('..') || trimmed.startsWith('.') || trimmed.endsWith('.')) {
    return { status: 'invalid', reason: 'malformed_dots', normalized: trimmed };
  }

  if (!STRICT_EMAIL_RE.test(trimmed)) {
    return { status: 'invalid', reason: 'malformed_email_syntax', normalized: trimmed };
  }

  const [localPart, domainPart] = lower.split('@');
  if (!localPart || !domainPart) {
    return { status: 'invalid', reason: 'malformed_email_syntax', normalized: trimmed };
  }

  if (PLACEHOLDER_LOCAL_PARTS.has(localPart) && !domainPart.endsWith('sonashi.ae')) {
    return { status: 'invalid', reason: 'placeholder_local_part', normalized: trimmed };
  }

  const tld = domainPart.split('.').pop() || '';
  if (tld.length < 2 || /^\d+$/.test(tld)) {
    return { status: 'invalid', reason: 'invalid_tld', normalized: trimmed };
  }

  return { status: 'valid', reason: null, normalized: lower };
}

/**
 * Inspects an array of Employee records and returns only flagged invalid records
 * without mutating any input objects.
 */
function findInvalidEmployeeEmails(employees = []) {
  const invalidRecords = [];
  let validCount = 0;
  let emptyCount = 0;

  for (const emp of employees) {
    const check = classifyEmployeeEmail(emp?.emailId);
    if (check.status === 'empty') {
      emptyCount += 1;
    } else if (check.status === 'valid') {
      validCount += 1;
    } else {
      invalidRecords.push({
        _id: emp._id,
        employeeId: emp.employeeId || '',
        employeeName: emp.employeeName || '',
        emailId: check.normalized,
        reason: check.reason,
      });
    }
  }

  return {
    totalScanned: employees.length,
    validCount,
    emptyCount,
    invalidCount: invalidRecords.length,
    invalidRecords,
  };
}

module.exports = {
  classifyEmployeeEmail,
  findInvalidEmployeeEmails,
};
