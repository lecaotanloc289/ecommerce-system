import { randomBytes } from 'node:crypto';
import { createBase32Plugin } from '@otplib/core';
import { crypto as nodeCrypto } from '@otplib/plugin-crypto-node';
import { generate, verify } from '@otplib/totp';
import { generateTOTP } from '@otplib/uri';
import { base32 } from '@scure/base';

/**
 * RFC 6238 TOTP through otplib v13's building blocks (decision G9: a vetted library, no
 * hand-written algorithm): `@otplib/totp` with Node's crypto and `@scure/base` for Base32.
 * The `otplib` meta-package is not used because its default Base32 plugin pulls `@scure/base` v2,
 * which is ESM-only and cannot be loaded by the CommonJS server under Jest.
 * Defaults everywhere: SHA-1, 6 digits, 30 s step — what every authenticator app supports.
 */
const base32Plugin = createBase32Plugin({
  name: 'scure-base32',
  encode: (data) => base32.encode(data).replace(/=+$/, ''),
  decode: (text) => {
    const clean = text.toUpperCase().replace(/=+$/, '');
    return base32.decode(clean.padEnd(Math.ceil(clean.length / 8) * 8, '='));
  },
});

/** Bytes of a new secret (160 bits, RFC 4226 §4 recommendation). */
const SECRET_BYTES = 20;
/** Accept the previous / next 30 s step too (clock drift): ±1 step, RFC 6238 §5.2. */
export const TOTP_TOLERANCE_SECONDS = 30;

/** A new random secret, Base32 without padding (what authenticator apps expect). */
export function newTotpSecret(): string {
  return base32Plugin.encode(new Uint8Array(randomBytes(SECRET_BYTES)));
}

/** `otpauth://totp/<issuer>:<label>?secret=…&issuer=…` for the enrolment QR code. */
export function totpUri(secret: string, issuer: string, label: string): string {
  return generateTOTP({ issuer, label, secret });
}

/**
 * The time step of `token` when it is valid within ±1 step of now **and** newer than
 * `afterTimeStep` (replay protection); null otherwise.
 */
export async function verifyTotp(
  secret: string,
  token: string,
  afterTimeStep: number | null,
): Promise<number | null> {
  const result = await verify({
    secret,
    token,
    crypto: nodeCrypto,
    base32: base32Plugin,
    epochTolerance: TOTP_TOLERANCE_SECONDS,
    ...(afterTimeStep !== null && { afterTimeStep }),
  });
  return result.valid ? result.timeStep : null;
}

/** The code of `secret` at `epochSeconds` (tests, local tooling). */
export function totpCode(secret: string, epochSeconds: number): Promise<string> {
  return generate({ secret, epoch: epochSeconds, crypto: nodeCrypto, base32: base32Plugin });
}
