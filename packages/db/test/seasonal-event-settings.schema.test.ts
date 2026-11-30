import { describe, it, expect, afterAll } from 'vitest';
import { type Prisma } from '@prisma/client';
import { prisma } from '../src/client.js';

// Exercises the `add_seasonal_event_settings` migration inside transactions that always roll
// back, so the database is left untouched.
const rollback = new Error('rollback');

async function withRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>) {
  await expect(
    prisma.$transaction(async (tx) => {
      await fn(tx);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
}

afterAll(() => prisma.$disconnect());

describe('seasonal_event_settings', () => {
  it('defaults a new row to enabled with no featured categories', async () => {
    await withRollback(async (tx) => {
      const row = await tx.seasonalEventSetting.create({ data: { eventId: 'christmas' } });
      expect(row).toMatchObject({ eventId: 'christmas', isEnabled: true, categoryIds: [] });
    });
  });

  it('keeps the category order and allows one row per event', async () => {
    await withRollback(async (tx) => {
      const ids = ['01JDZZ00000000000000000003', '01JDZZ00000000000000000001'];
      await tx.seasonalEventSetting.create({
        data: { eventId: 'mid-autumn', isEnabled: false, categoryIds: ids },
      });
      const stored = await tx.seasonalEventSetting.findUniqueOrThrow({
        where: { eventId: 'mid-autumn' },
      });
      expect(stored.categoryIds).toEqual(ids);
      expect(stored.isEnabled).toBe(false);
      // A second insert for the same event violates the primary key (savepoint keeps `tx` usable).
      await tx.$executeRaw`SAVEPOINT dup`;
      await expect(
        tx.seasonalEventSetting.create({ data: { eventId: 'mid-autumn' } }),
      ).rejects.toMatchObject({ code: 'P2002' });
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT dup`;
    });
  });
});
