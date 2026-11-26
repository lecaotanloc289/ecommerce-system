import { Redis } from 'ioredis';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { ulid } from 'ulid';
import { prisma, resetDb } from './fixtures';

export const GRACE_SECONDS = 120;

/** Throwaway Redis 7 container for one test file (never the local 6379). */
export async function startRedis(): Promise<{ url: string; stop: () => Promise<void> }> {
  const container: StartedTestContainer = await new GenericContainer('redis:7-alpine')
    .withExposedPorts(6379)
    .start();
  return {
    url: `redis://${container.getHost()}:${container.getMappedPort(6379)}`,
    stop: async () => {
      await container.stop();
    },
  };
}

/** Empties the DB and creates what a live session needs: owner, ACTIVE vendor, settings. */
export async function resetLiveDb(): Promise<{ userId: string; vendorId: string }> {
  await resetDb();
  const userId = ulid();
  const vendorId = ulid();
  await prisma.user.create({ data: { id: userId, name: 'Vendor Owner' } });
  await prisma.vendor.create({
    data: {
      id: vendorId,
      ownerId: userId,
      slug: `vendor-${vendorId.toLowerCase()}`,
      displayName: 'Test Vendor',
      status: 'ACTIVE',
    },
  });
  await prisma.platformSettings.create({
    data: {
      id: ulid(),
      supportedCurrencies: ['VND', 'USD'],
      liveDisconnectGraceSeconds: GRACE_SECONDS,
    },
  });
  return { userId, vendorId };
}

type SessionOverrides = Partial<{
  status: 'SCHEDULED' | 'LIVE' | 'ENDED' | 'CANCELLED';
  liveInputId: string | null;
  encoderConnectedAt: Date | null;
  encoderDisconnectedAt: Date | null;
  startedAt: Date | null;
  endReason: 'VENDOR' | 'DISCONNECT_TIMEOUT' | 'TERMINATED' | null;
  endedAt: Date | null;
  peakViewers: number;
}>;

export async function createSession(
  owner: { userId: string; vendorId: string },
  overrides: SessionOverrides = {},
): Promise<string> {
  const id = ulid();
  await prisma.liveSession.create({
    data: {
      id,
      vendorId: owner.vendorId,
      createdById: owner.userId,
      idempotencyKey: ulid(),
      title: 'Test live',
      ...overrides,
    },
  });
  return id;
}

export function liveSession(id: string) {
  return prisma.liveSession.findUniqueOrThrow({ where: { id } });
}

/** Subscribes to a channel; `messages` fills as JSON messages arrive. */
export async function subscribe(
  url: string,
  channel: string,
): Promise<{ messages: unknown[]; close: () => Promise<void> }> {
  const sub = new Redis(url);
  const messages: unknown[] = [];
  sub.on('message', (_channel: string, message: string) => {
    messages.push(JSON.parse(message));
  });
  await sub.subscribe(channel);
  return {
    messages,
    close: async () => {
      await sub.quit();
    },
  };
}
