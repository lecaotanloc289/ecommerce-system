import { HeadObjectCommand, NotFound } from '@aws-sdk/client-s3';
import { type PresignResponse, PresignResponseSchema } from '@repo/core';
import { ulid } from 'ulid';
import { type StorageOwner, StorageService } from '../../src/storage/storage.service';
import { createTestApp, makeUser, makeVendor, type TestApp } from '../support';
import { startTestS3, type TestS3 } from '../support/s3';

/**
 * StorageService against a real S3 server (RustFS container, started for this file only): the
 * presigned URLs are actually used, so the content-type / size binding and the private bucket
 * are enforced by S3 itself, not asserted on a mocked presigner (that is `test/storage/`).
 */
describe('StorageService (real S3)', () => {
  const PDF = '%PDF-1.7\n% storage integration test\n';
  const PNG = 'not-really-a-png-but-s3-does-not-sniff';
  const size = (body: string): number => Buffer.byteLength(body);

  let s3: TestS3;
  let t: TestApp;
  let storage: StorageService;
  let user: StorageOwner & { type: 'user' };
  let vendor: StorageOwner & { type: 'vendor' };

  // Longer than the default hook timeout: a cold runner first pulls the RustFS image (~135 MB),
  // which globalSetup does not do for this lazily started container.
  beforeAll(async () => {
    s3 = await startTestS3();
    t = await createTestApp({ env: s3.env });
    storage = t.app.get(StorageService);
  }, 180_000);

  afterAll(async () => {
    await t?.close();
    await s3?.stop();
  });

  beforeEach(() => {
    // Fresh owners per test: keys never collide, so the bucket needs no clean-up.
    user = { type: 'user', userId: ulid() };
    vendor = { type: 'vendor', vendorId: ulid() };
  });

  /** What a browser does with a presign response: PUT the bytes with the returned headers. */
  function put(
    presigned: Pick<PresignResponse, 'url' | 'headers'>,
    body: string,
    headers: Record<string, string> = presigned.headers,
  ): Promise<Response> {
    return fetch(presigned.url, { method: 'PUT', headers, body });
  }

  /** Content-Type + byte length of a stored object, or null when S3 has no such object. */
  async function stored(bucket: string, key: string) {
    try {
      const head = await s3.client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return { contentType: head.ContentType, size: head.ContentLength };
    } catch (error) {
      if (error instanceof NotFound) return null;
      throw error;
    }
  }

  async function expectSignatureRejected(response: Response): Promise<void> {
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('SignatureDoesNotMatch');
  }

  describe('presignPut', () => {
    it('uploads a kyc document to the private bucket with the signed type and size', async () => {
      const presigned = await storage.presignPut('kyc', user, 'application/pdf', size(PDF));
      expect(presigned.url.startsWith(`${s3.env.S3_ENDPOINT}/${s3.buckets.kyc}/kyc/`)).toBe(true);
      expect(presigned.key.startsWith(`kyc/${user.userId}/`)).toBe(true);

      const response = await put(presigned, PDF);

      expect(response.status).toBe(200);
      await expect(stored(s3.buckets.kyc, presigned.key)).resolves.toEqual({
        contentType: 'application/pdf',
        size: size(PDF),
      });
      await expect(stored(s3.buckets.media, presigned.key)).resolves.toBeNull();
    });

    it.each(['product-image', 'vendor-logo'] as const)(
      'uploads a %s to the media bucket under the vendor prefix',
      async (purpose) => {
        const presigned = await storage.presignPut(purpose, vendor, 'image/png', size(PNG));
        expect(presigned.key.startsWith(`media/vendors/${vendor.vendorId}/`)).toBe(true);

        expect((await put(presigned, PNG)).status).toBe(200);

        await expect(stored(s3.buckets.media, presigned.key)).resolves.toEqual({
          contentType: 'image/png',
          size: size(PNG),
        });
      },
    );

    it('S3 rejects a PUT with another Content-Type (403) and stores nothing', async () => {
      const presigned = await storage.presignPut('kyc', user, 'application/pdf', size(PDF));

      await expectSignatureRejected(await put(presigned, PDF, { 'Content-Type': 'image/png' }));
      // An allowed type is not enough either: it must be the one that was signed.
      await expectSignatureRejected(
        await put(presigned, PDF, { 'Content-Type': 'application/octet-stream' }),
      );

      await expect(stored(s3.buckets.kyc, presigned.key)).resolves.toBeNull();
    });

    it('S3 rejects a body larger or smaller than the signed size (403) and stores nothing', async () => {
      const presigned = await storage.presignPut('kyc', user, 'application/pdf', size(PDF));

      await expectSignatureRejected(await put(presigned, `${PDF}one byte too many`));
      await expectSignatureRejected(await put(presigned, PDF.slice(0, -1)));
      await expectSignatureRejected(await put(presigned, ''));

      await expect(stored(s3.buckets.kyc, presigned.key)).resolves.toBeNull();
      // The URL itself is still good: the declared upload goes through afterwards.
      expect((await put(presigned, PDF)).status).toBe(200);
    });

    it('a presigned PUT is bound to its key: it cannot write another object', async () => {
      const presigned = await storage.presignPut('kyc', user, 'application/pdf', size(PDF));
      const otherKey = `kyc/${ulid()}/${ulid()}.pdf`;
      const url = presigned.url.replace(presigned.key, otherKey);
      expect(url).not.toBe(presigned.url);

      await expectSignatureRejected(await put({ url, headers: presigned.headers }, PDF));

      await expect(stored(s3.buckets.kyc, otherKey)).resolves.toBeNull();
    });

    it('refuses a disallowed content type or an oversize file before signing anything', async () => {
      await expect(storage.presignPut('kyc', user, 'image/gif', size(PNG))).rejects.toMatchObject({
        code: 'upload.error.content-type-not-allowed',
      });
      await expect(
        storage.presignPut('product-image', vendor, 'application/pdf', size(PDF)),
      ).rejects.toMatchObject({ code: 'upload.error.content-type-not-allowed' });
      await expect(
        storage.presignPut('kyc', user, 'application/pdf', 10 * 1024 * 1024 + 1),
      ).rejects.toMatchObject({ code: 'upload.error.too-large' });
    });
  });

  describe('presignGet', () => {
    async function uploadKyc(): Promise<string> {
      const presigned = await storage.presignPut('kyc', user, 'application/pdf', size(PDF));
      expect((await put(presigned, PDF)).status).toBe(200);
      return presigned.key;
    }

    it('returns the stored kyc document through the signed link', async () => {
      const key = await uploadKyc();

      const response = await fetch(await storage.presignGet(key));

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/pdf');
      expect(await response.text()).toBe(PDF);
    });

    it('the kyc bucket is private: no signature, a forged one or another key → 403', async () => {
      const key = await uploadKyc();
      const url = await storage.presignGet(key);

      const unsigned = await fetch(new URL(url).origin + new URL(url).pathname);
      expect(unsigned.status).toBe(403);

      const forged = new URL(url);
      forged.searchParams.set('X-Amz-Signature', '0'.repeat(64));
      expect((await fetch(forged)).status).toBe(403);

      const otherKey = await uploadKyc();
      expect((await fetch(url.replace(key, otherKey))).status).toBe(403);
    });

    it('a GET link cannot be used to overwrite the document', async () => {
      const key = await uploadKyc();
      const url = await storage.presignGet(key);

      const overwrite = await put({ url, headers: { 'Content-Type': 'application/pdf' } }, 'x');

      expect(overwrite.status).toBe(403);
      await expect(stored(s3.buckets.kyc, key)).resolves.toEqual({
        contentType: 'application/pdf',
        size: size(PDF),
      });
    });

    it('does not check that the object exists: a never-uploaded key signs fine and reads 404', async () => {
      const presigned = await storage.presignPut('kyc', user, 'application/pdf', size(PDF));

      const response = await fetch(await storage.presignGet(presigned.key));

      expect(response.status).toBe(404);
    });

    it('refuses to sign media keys', async () => {
      const presigned = await storage.presignPut('vendor-logo', vendor, 'image/png', size(PNG));
      expect(() => storage.presignGet(presigned.key)).toThrow(
        expect.objectContaining({ code: 'upload.error.invalid-key' }),
      );
    });
  });

  describe('assertOwnedKey', () => {
    it('accepts the key of an uploaded object for the owner it was issued to, nobody else', async () => {
      const kyc = await storage.presignPut('kyc', user, 'application/pdf', size(PDF));
      const media = await storage.presignPut('product-image', vendor, 'image/png', size(PNG));
      expect((await put(kyc, PDF)).status).toBe(200);
      expect((await put(media, PNG)).status).toBe(200);
      const invalidKey = expect.objectContaining({ code: 'upload.error.invalid-key' });

      expect(storage.assertOwnedKey(kyc.key, user)).toBe(kyc.key);
      expect(storage.assertOwnedKey(media.key, vendor)).toBe(media.key);

      expect(() => storage.assertOwnedKey(kyc.key, { type: 'user', userId: ulid() })).toThrow(
        invalidKey,
      );
      expect(() => storage.assertOwnedKey(kyc.key, vendor)).toThrow(invalidKey);
      expect(() => storage.assertOwnedKey(media.key, { type: 'vendor', vendorId: ulid() })).toThrow(
        invalidKey,
      );
      expect(() => storage.assertOwnedKey(media.key, user)).toThrow(invalidKey);
      // The bucket name S3 shows in the path is not part of the key.
      expect(() => storage.assertOwnedKey(`${s3.buckets.kyc}/${kyc.key}`, user)).toThrow(
        invalidKey,
      );
    });
  });

  describe('POST /v1/uploads/presign', () => {
    async function presign(headers: { authorization: string }, payload: object) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/v1/uploads/presign',
        headers,
        payload,
      });
      expect(res.statusCode).toBe(200);
      return PresignResponseSchema.parse(res.json());
    }

    it('a customer uploads a kyc document with exactly what the endpoint returned', async () => {
      const customer = await makeUser(t.db);
      const presigned = await presign(await t.authHeader(customer), {
        purpose: 'kyc',
        contentType: 'application/pdf',
        size: size(PDF),
      });

      expect((await put(presigned, PDF)).status).toBe(200);

      await expect(stored(s3.buckets.kyc, presigned.key)).resolves.toEqual({
        contentType: 'application/pdf',
        size: size(PDF),
      });
      const owner: StorageOwner = { type: 'user', userId: customer.id };
      expect(storage.assertOwnedKey(presigned.key, owner)).toBe(presigned.key);
    });

    it('a vendor uploads a product image under the vendor taken from the token', async () => {
      const { vendor: shop, owner } = await makeVendor(t.db);
      const presigned = await presign(await t.authHeader(owner), {
        purpose: 'product-image',
        contentType: 'image/png',
        size: size(PNG),
      });

      expect((await put(presigned, PNG)).status).toBe(200);

      expect(presigned.key.startsWith(`media/vendors/${shop.id}/`)).toBe(true);
      await expect(stored(s3.buckets.media, presigned.key)).resolves.toEqual({
        contentType: 'image/png',
        size: size(PNG),
      });
    });
  });
});
