import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { GenericContainer, Wait } from 'testcontainers';

/**
 * S3 for integration specs: one RustFS container (the S3-compatible server local dev uses, see
 * docker-compose.yml), pinned so an upstream release cannot change the suite. NOT part of
 * global-setup — only the spec that needs object storage pays for it:
 *
 * ```ts
 * let s3: TestS3;
 * let t: TestApp;
 * beforeAll(async () => {
 *   s3 = await startTestS3();
 *   t = await createTestApp({ env: s3.env });
 * });
 * afterAll(async () => {
 *   await t?.close();
 *   await s3?.stop();
 * });
 * ```
 */
const IMAGE = 'rustfs/rustfs:1.0.6';
const S3_PORT = 9000;
const ACCESS_KEY_ID = 'harness-access-key';
const SECRET_ACCESS_KEY = 'harness-secret-key';
const REGION = 'us-east-1';
/** Same names as the env defaults (`S3_BUCKET_KYC`, `S3_BUCKET_MEDIA`). */
const BUCKETS = { kyc: 'kyc', media: 'media' } as const;

export interface TestS3 {
  /** `S3_*` values for `createTestApp({ env })` / `testEnv()`; both buckets already exist. */
  env: Record<string, string>;
  buckets: typeof BUCKETS;
  /** Root-credential client on the same endpoint, to inspect what the code under test stored. */
  client: S3Client;
  stop(): Promise<void>;
}

export async function startTestS3(): Promise<TestS3> {
  const container = await new GenericContainer(IMAGE)
    .withEnvironment({ RUSTFS_ACCESS_KEY: ACCESS_KEY_ID, RUSTFS_SECRET_KEY: SECRET_ACCESS_KEY })
    .withExposedPorts(S3_PORT)
    .withWaitStrategy(Wait.forHttp('/health', S3_PORT).forStatusCode(200))
    .start();
  const endpoint = `http://${container.getHost()}:${container.getMappedPort(S3_PORT)}`;
  const client = new S3Client({
    endpoint,
    region: REGION,
    forcePathStyle: true,
    credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
  });
  const stop = async (): Promise<void> => {
    client.destroy();
    await container.stop();
  };
  try {
    for (const bucket of Object.values(BUCKETS)) {
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    env: {
      S3_ENDPOINT: endpoint,
      S3_REGION: REGION,
      S3_ACCESS_KEY_ID: ACCESS_KEY_ID,
      S3_SECRET_ACCESS_KEY: SECRET_ACCESS_KEY,
      S3_FORCE_PATH_STYLE: 'true',
      S3_BUCKET_KYC: BUCKETS.kyc,
      S3_BUCKET_MEDIA: BUCKETS.media,
    },
    buckets: BUCKETS,
    client,
    stop,
  };
}
