import Redis from 'ioredis';
import { REFRESH_REUSE_GRACE_MS, RefreshTokenStore } from '../../src/auth/refresh-token.store';
import { revokeAllForUser } from '../../src/auth/session-index';

/** Real Redis (harness container, this worker's DB) — exercises the atomic Lua scripts. */
describe('RefreshTokenStore (Redis)', () => {
  let redis: Redis;
  let store: RefreshTokenStore;
  const admin = { app: 'admin' as const };

  beforeAll(() => {
    redis = new Redis(process.env.REDIS_URL ?? '');
    store = new RefreshTokenStore(redis);
  });

  afterAll(async () => {
    await redis?.quit();
  });

  beforeEach(() => redis.flushdb());

  it('creates a family with hash + userId + session metadata, a TTL, and indexes it', async () => {
    await store.createFamily('fam1', 'user1', 'hash-a', 3600, {
      app: 'admin',
      ip: '203.0.113.7',
      userAgent: 'Firefox',
    });
    await expect(redis.hgetall('auth:rt:family:fam1')).resolves.toEqual({
      userId: 'user1',
      current: 'hash-a',
      app: 'admin',
      createdAt: expect.stringMatching(/^\d+$/),
      lastUsedAt: expect.stringMatching(/^\d+$/),
      ip: '203.0.113.7',
      ua: 'Firefox',
    });
    const ttl = await redis.ttl('auth:rt:family:fam1');
    expect(ttl).toBeGreaterThan(3590);
    expect(ttl).toBeLessThanOrEqual(3600);
    await expect(redis.smembers('auth:rt:user:user1')).resolves.toEqual(['fam1']);
    await expect(redis.ttl('auth:rt:user:user1')).resolves.toBeGreaterThan(3590);
  });

  it('rotates when the presented hash is current, refreshing the TTL and the activity', async () => {
    await store.createFamily('fam1', 'user1', 'hash-a', 60, admin);
    await expect(
      store.rotate('fam1', 'user1', 'hash-a', 'hash-b', 7200, { nowMs: 1234, ip: '198.51.100.2' }),
    ).resolves.toBe('rotated');
    await expect(
      redis.hmget('auth:rt:family:fam1', 'current', 'lastUsedAt', 'ip'),
    ).resolves.toEqual(['hash-b', '1234', '198.51.100.2']);
    await expect(redis.ttl('auth:rt:family:fam1')).resolves.toBeGreaterThan(7000);
    await expect(redis.ttl('auth:rt:user:user1')).resolves.toBeGreaterThan(7000);
  });

  it('a family from before the session index joins it at its next rotation', async () => {
    await redis.hset('auth:rt:family:legacy', { userId: 'user1', current: 'hash-a' });
    await store.rotate('legacy', 'user1', 'hash-a', 'hash-b', 60);
    await expect(redis.smembers('auth:rt:user:user1')).resolves.toEqual(['legacy']);
    const [session] = await store.listSessions('user1');
    expect(session).toMatchObject({ familyId: 'legacy', app: null, createdAt: null });
  });

  it('detects reuse of a stale hash after the grace window and deletes the family', async () => {
    const t0 = Date.now();
    await store.createFamily('fam1', 'user1', 'hash-a', 60, admin);
    await store.rotate('fam1', 'user1', 'hash-a', 'hash-b', 60, { nowMs: t0 });

    const late = t0 + REFRESH_REUSE_GRACE_MS + 1;
    await expect(
      store.rotate('fam1', 'user1', 'hash-a', 'hash-c', 60, { nowMs: late }),
    ).resolves.toBe('reused');
    await expect(redis.exists('auth:rt:family:fam1')).resolves.toBe(0);
    await expect(redis.sismember('auth:rt:user:user1', 'fam1')).resolves.toBe(0);
    await expect(
      store.rotate('fam1', 'user1', 'hash-b', 'hash-d', 60, { nowMs: late }),
    ).resolves.toBe('missing');
  });

  it('treats a retry of the just-rotated hash within the grace window as benign', async () => {
    const t0 = Date.now();
    await store.createFamily('fam1', 'user1', 'hash-a', 60, admin);
    await store.rotate('fam1', 'user1', 'hash-a', 'hash-b', 60, { nowMs: t0 });

    await expect(
      store.rotate('fam1', 'user1', 'hash-a', 'hash-x', 60, { nowMs: t0 + REFRESH_REUSE_GRACE_MS }),
    ).resolves.toBe('grace');
    // Nothing changed: hash-b is still current and rotates normally.
    await expect(redis.hget('auth:rt:family:fam1', 'current')).resolves.toBe('hash-b');
    await expect(
      store.rotate('fam1', 'user1', 'hash-b', 'hash-c', 60, { nowMs: t0 + 1 }),
    ).resolves.toBe('rotated');
  });

  it('a hash two rotations old is reuse even inside the grace window', async () => {
    const t0 = Date.now();
    await store.createFamily('fam1', 'user1', 'hash-a', 60, admin);
    await store.rotate('fam1', 'user1', 'hash-a', 'hash-b', 60, { nowMs: t0 });
    await store.rotate('fam1', 'user1', 'hash-b', 'hash-c', 60, { nowMs: t0 });
    await expect(
      store.rotate('fam1', 'user1', 'hash-a', 'hash-x', 60, { nowMs: t0 }),
    ).resolves.toBe('reused');
  });

  it('two concurrent refreshes with the same token: one rotates, the other is a grace retry', async () => {
    await store.createFamily('fam1', 'user1', 'hash-a', 60, admin);
    const results = await Promise.all([
      store.rotate('fam1', 'user1', 'hash-a', 'hash-b', 60),
      store.rotate('fam1', 'user1', 'hash-a', 'hash-c', 60),
    ]);
    expect(results.sort()).toEqual(['grace', 'rotated']);
    await expect(redis.exists('auth:rt:family:fam1')).resolves.toBe(1);
  });

  it('reports unknown families as missing and revokes idempotently', async () => {
    await expect(store.rotate('nope', 'user1', 'h', 'h2', 60)).resolves.toBe('missing');
    await store.createFamily('fam1', 'user1', 'hash-a', 60, admin);
    await store.revokeFamily('fam1', 'user1');
    await store.revokeFamily('fam1', 'user1');
    await expect(store.rotate('fam1', 'user1', 'hash-a', 'hash-b', 60)).resolves.toBe('missing');
    await expect(redis.smembers('auth:rt:user:user1')).resolves.toEqual([]);
  });

  it('marks MFA (the factor id) only on a live admin family of the same user', async () => {
    await store.createFamily('fam1', 'user1', 'hash-a', 60, admin);
    await store.createFamily('web1', 'user1', 'hash-w', 60, { app: 'web' });
    await expect(store.markMfaVerified('fam1', 'user2', 'F1')).resolves.toBe(false);
    await expect(store.markMfaVerified('web1', 'user1', 'F1')).resolves.toBe(false);
    await expect(store.markMfaVerified('fam1', 'user1', 'F1')).resolves.toBe(true);
    await expect(store.getFamily('fam1')).resolves.toMatchObject({ mfaFactorId: 'F1' });
    // clearing another factor id is a no-op; the recorded one is removed
    await store.clearMfaVerified('fam1', 'F0');
    await expect(store.getFamily('fam1')).resolves.toMatchObject({ mfaFactorId: 'F1' });
    await store.clearMfaVerified('fam1', 'F1');
    await expect(store.getFamily('fam1')).resolves.toMatchObject({ mfaFactorId: null });
    // never resurrects a deleted family
    await store.revokeFamily('fam1', 'user1');
    await expect(store.markMfaVerified('fam1', 'user1', 'F1')).resolves.toBe(false);
    await expect(redis.exists('auth:rt:family:fam1')).resolves.toBe(0);
  });

  describe('session index', () => {
    it('lists the user’s live sessions, newest activity first, and prunes dead ids', async () => {
      await store.createFamily('old', 'user1', 'h1', 60, admin);
      await store.createFamily('new', 'user1', 'h2', 60, { app: 'web' });
      await store.createFamily('other', 'user2', 'h3', 60, admin);
      await store.rotate('new', 'user1', 'h2', 'h2b', 60, { nowMs: Date.now() + 5_000 });
      await redis.del('auth:rt:family:old'); // expired
      await redis.sadd('auth:rt:user:user1', 'other'); // never someone else's

      const sessions = await store.listSessions('user1');
      expect(sessions.map((s) => s.familyId)).toEqual(['new']);
      expect(sessions[0]).toMatchObject({ app: 'web', mfaFactorId: null });
      await expect(redis.smembers('auth:rt:user:user1')).resolves.toEqual(['new']);
    });

    it('revokes one session only when it belongs to the user', async () => {
      await store.createFamily('fam1', 'user1', 'h1', 60, admin);
      await expect(store.revokeSession('user2', 'fam1')).resolves.toBe(false);
      await expect(redis.exists('auth:rt:family:fam1')).resolves.toBe(1);
      await expect(store.revokeSession('user1', 'fam1')).resolves.toBe(true);
      await expect(redis.exists('auth:rt:family:fam1')).resolves.toBe(0);
    });

    it('revokeAllForUser signs out every session of the user, optionally keeping one', async () => {
      await store.createFamily('a', 'user1', 'h1', 60, admin);
      await store.createFamily('b', 'user1', 'h2', 60, admin);
      await store.createFamily('c', 'user1', 'h3', 60, { app: 'web' });
      await store.createFamily('x', 'user2', 'h4', 60, admin);

      await expect(store.revokeAllForUser('user1', 'b')).resolves.toBe(2);
      await expect(redis.exists('auth:rt:family:a', 'auth:rt:family:c')).resolves.toBe(0);
      await expect(redis.smembers('auth:rt:user:user1')).resolves.toEqual(['b']);

      // The exported function (for callers outside AuthModule) revokes the rest.
      await expect(revokeAllForUser(redis, 'user1')).resolves.toBe(1);
      await expect(redis.exists('auth:rt:family:b')).resolves.toBe(0);
      await expect(redis.exists('auth:rt:family:x')).resolves.toBe(1);
      await expect(revokeAllForUser(redis, 'user1')).resolves.toBe(0);
    });
  });
});
