import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
} from 'node:crypto';
import { MFA_RECOVERY_CODE_ALPHABET, MFA_RECOVERY_CODE_COUNT } from '@repo/core';

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const RECOVERY_CODE_LENGTH = 10;

/**
 * Secrets of the admin second factor (decision G9), keyed by `MFA_ENCRYPTION_KEY` (32 bytes):
 *
 * - TOTP secrets: AES-256-GCM, ciphertext `v1.<iv>.<tag>.<data>` (base64url parts), the user id
 *   bound as additional authenticated data — a ciphertext copied onto another user's row won't
 *   decrypt (same scheme as the Zalo credentials in `workers/zalo`).
 * - Recovery codes: HMAC-SHA256 under a sub-key derived with HKDF, so a database leak alone does
 *   not allow an offline guess of the ~49-bit codes.
 */
export class MfaCrypto {
  private readonly key: Buffer;
  private readonly recoveryKey: Buffer;

  constructor(base64Key: string) {
    this.key = Buffer.from(base64Key, 'base64');
    if (this.key.length !== 32) throw new Error('MFA_ENCRYPTION_KEY must be 32 bytes');
    this.recoveryKey = Buffer.from(
      hkdfSync('sha256', this.key, Buffer.alloc(0), 'mfa-recovery-codes', 32),
    );
  }

  encryptSecret(secret: string, userId: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(userId, 'utf8'));
    const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return [VERSION, iv, cipher.getAuthTag(), data]
      .map((part) => (typeof part === 'string' ? part : part.toString('base64url')))
      .join('.');
  }

  /** Throws on a wrong key or user, a tampered ciphertext or an unknown format. */
  decryptSecret(ciphertext: string, userId: string): string {
    const [version, iv, tag, data] = ciphertext.split('.');
    if (version !== VERSION || iv === undefined || tag === undefined || data === undefined) {
      throw new Error('Unrecognised MFA secret format');
    }
    // A fixed 16-byte tag: never accept a truncated one (easier to forge).
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64url'), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(userId, 'utf8'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(data, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  }

  /** Lookup hash of a **normalised** recovery code (`normalizeRecoveryCode`). */
  hashRecoveryCode(userId: string, normalizedCode: string): string {
    return createHmac('sha256', this.recoveryKey)
      .update(`${userId}:${normalizedCode}`)
      .digest('hex');
  }
}

/** Fresh recovery codes, normalised (10 chars of `MFA_RECOVERY_CODE_ALPHABET`). */
export function generateRecoveryCodes(count = MFA_RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () =>
    Array.from(
      { length: RECOVERY_CODE_LENGTH },
      () => MFA_RECOVERY_CODE_ALPHABET[randomInt(MFA_RECOVERY_CODE_ALPHABET.length)],
    ).join(''),
  );
}

/** How codes are shown to the user: `ABCDE-FGHJK`. */
export function formatRecoveryCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}
