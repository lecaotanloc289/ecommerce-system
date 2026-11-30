/**
 * Redaction of request bodies before they are stored in the audit log (decision G10). Secrets,
 * tokens, passwords, OTP / recovery codes and bank / card account numbers never reach
 * `audit_logs.metadata`; long strings, big arrays and deep nesting are truncated so one row stays
 * small. Pure functions — unit-tested in `test/common/audit.spec.ts`.
 */

/** JSON as stored in `audit_logs.metadata`. */
export type AuditJson =
  | string
  | number
  | boolean
  | null
  | AuditJson[]
  | { [key: string]: AuditJson };

export const REDACTED = '[redacted]';
export const AUDIT_MAX_STRING = 500;
export const AUDIT_MAX_ARRAY = 50;
export const AUDIT_MAX_DEPTH = 6;

/** Matched anywhere in the lower-cased key with separators removed (`access_token`, `apiKey`). */
const SENSITIVE_FRAGMENTS = [
  'token',
  'secret',
  'password',
  'passcode',
  'credential',
  'cookie',
  'authorization',
  'signature',
  'apikey',
  'privatekey',
  'recoverycode',
  'mfacode',
  'otpcode',
  'accountnumber',
  'bankaccount',
  'cardnumber',
] as const;

/** Matched only as a whole word of the key (`otp`, `totp`, `cvv` would hit unrelated keys as fragments). */
const SENSITIVE_WORDS = new Set(['otp', 'totp', 'hotp', 'cvv', 'cvc', 'iban', 'pin']);

/**
 * A digits-only value (`"123456"` or `123456`) under a key with one of these words is an OTP /
 * one-time code (`code`, `smsCode`, `verification`, `verificationCode`, `challenge`); coupon
 * codes like `SALE10` are kept.
 */
const CODE_WORDS = new Set(['code', 'verification', 'verify', 'challenge']);
const NUMERIC_CODE = /^\d{4,10}$/;

function isOneTimeCode(key: string, value: unknown): boolean {
  const digits =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number' && Number.isInteger(value) && value >= 0
        ? String(value)
        : null;
  return (
    digits !== null &&
    NUMERIC_CODE.test(digits) &&
    keyWords(key).some((word) => CODE_WORDS.has(word))
  );
}

function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '');
}

export function isSensitiveKey(key: string): boolean {
  const flat = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (SENSITIVE_FRAGMENTS.some((fragment) => flat.includes(fragment))) return true;
  return keyWords(key).some((word) => SENSITIVE_WORDS.has(word));
}

/**
 * A JSON-safe, redacted copy of `value` (never mutates it). Objects: sensitive keys → `[redacted]`,
 * a digits-only one-time code (string or number, `isOneTimeCode`) → `[redacted]`. Strings over `AUDIT_MAX_STRING` and arrays over
 * `AUDIT_MAX_ARRAY` are cut; below `AUDIT_MAX_DEPTH` levels everything becomes `[truncated]`.
 * Non-JSON values (functions, symbols, bigint) are stringified or dropped.
 */
export function redactForAudit(value: unknown, depth = 0): AuditJson {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    return value.length > AUDIT_MAX_STRING ? `${value.slice(0, AUDIT_MAX_STRING)}…` : value;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (depth >= AUDIT_MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) {
    const items: unknown[] = value.slice(0, AUDIT_MAX_ARRAY);
    const copy = items.map((item) => redactForAudit(item, depth + 1));
    if (value.length > AUDIT_MAX_ARRAY) copy.push(`[+${value.length - AUDIT_MAX_ARRAY} more]`);
    return copy;
  }
  if (typeof value === 'object') {
    const copy: Record<string, AuditJson> = {};
    for (const [key, item] of Object.entries(value)) {
      if (isSensitiveKey(key) || isOneTimeCode(key, item)) copy[key] = REDACTED;
      else copy[key] = redactForAudit(item, depth + 1);
    }
    return copy;
  }
  return null;
}
