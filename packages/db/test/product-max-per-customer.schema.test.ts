import { describe, it, expect, afterAll } from 'vitest';
import { type Prisma } from '@prisma/client';
import { ulid } from 'ulid';
import { prisma } from '../src/client.js';

// Exercises the `add_product_max_per_customer` migration (decision H12) inside transactions that
// always roll back, so the database is left untouched. Rows are self-contained (no seed needed).
const rollback = new Error('rollback');

async function withRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>) {
  await expect(
    prisma.$transaction(async (tx) => {
      await fn(tx);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
}

async function createProduct(tx: Prisma.TransactionClient, maxPerCustomer?: number | null) {
  const owner = await tx.user.create({
    data: { id: ulid(), email: `${ulid()}@test.local`, name: 'T' },
  });
  const vendor = await tx.vendor.create({
    data: {
      id: ulid(),
      ownerId: owner.id,
      slug: `v-${ulid()}`,
      displayName: 'V',
      status: 'ACTIVE',
    },
  });
  return tx.product.create({
    data: {
      id: ulid(),
      vendorId: vendor.id,
      basePriceAmount: 100_000n,
      ...(maxPerCustomer !== undefined && { maxPerCustomer }),
    },
  });
}

afterAll(() => prisma.$disconnect());

describe('products.max_per_customer', () => {
  it('defaults to NULL (no limit), accepts 1..999 and can be cleared', async () => {
    await withRollback(async (tx) => {
      expect((await createProduct(tx)).maxPerCustomer).toBeNull();
      expect((await createProduct(tx, 1)).maxPerCustomer).toBe(1);
      const product = await createProduct(tx, 999);
      expect(product.maxPerCustomer).toBe(999);
      const cleared = await tx.product.update({
        where: { id: product.id },
        data: { maxPerCustomer: null },
      });
      expect(cleared.maxPerCustomer).toBeNull();
    });
  });

  it.each([0, -1, 1000])(
    'rejects %i on insert (CHECK products_max_per_customer_check)',
    async (value) => {
      await withRollback(async (tx) => {
        await expect(createProduct(tx, value)).rejects.toThrow(/products_max_per_customer_check/);
      });
    },
  );

  it('rejects an out-of-range update too', async () => {
    await withRollback(async (tx) => {
      const product = await createProduct(tx, 5);
      await expect(
        tx.product.update({ where: { id: product.id }, data: { maxPerCustomer: 1000 } }),
      ).rejects.toThrow(/products_max_per_customer_check/);
    });
  });
});
