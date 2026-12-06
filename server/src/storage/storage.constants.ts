import type { UploadPurpose } from '@repo/core';

/** Presigned PUT lifetime in seconds (roadmap D13: 5 minutes). */
export const PRESIGN_PUT_TTL_SECONDS = 5 * 60;
/** KYC documents are read by platform staff through a very short-lived link. */
export const PRESIGN_GET_TTL_SECONDS = 60;
/** Per-file ceiling for every purpose (the core schema allows up to 20 MB; the server is stricter). */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * Presign quota per owner and fixed 24h window (Redis counter `upload:quota:{user|vendor}:{id}`).
 * Presigned objects are not tied to a DB row until a feature attaches the key, so without a cap a
 * signed-in user could fill the buckets with unreferenced 10 MB objects. KYC: per user (a vendor
 * application needs 2 documents; retries and re-applications fit easily). Media: per vendor,
 * shared by owner and staff (product images and logos).
 */
export const KYC_PRESIGN_DAILY_LIMIT = 20;
export const MEDIA_PRESIGN_DAILY_LIMIT = 500;
export const PRESIGN_QUOTA_WINDOW_SECONDS = 24 * 60 * 60;

export type StorageBucketKind = 'kyc' | 'media';

export interface PurposeRule {
  bucket: StorageBucketKind;
  /** Allowed content types → file extension used in the object key. */
  extensions: Readonly<Record<string, string>>;
}

const IMAGES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } as const;

export const PURPOSE_RULES: Readonly<Record<UploadPurpose, PurposeRule>> = {
  kyc: { bucket: 'kyc', extensions: { ...IMAGES, 'application/pdf': 'pdf' } },
  'product-image': { bucket: 'media', extensions: IMAGES },
  'vendor-logo': { bucket: 'media', extensions: IMAGES },
  'vendor-banner': { bucket: 'media', extensions: IMAGES },
};

export const IMAGE_EXTENSIONS = ['jpg', 'png', 'webp'] as const;

/** Extensions allowed in `kyc/` keys (media keys are images only); validates keys coming back in. */
export const KEY_EXTENSIONS = ['jpg', 'png', 'webp', 'pdf'] as const;
