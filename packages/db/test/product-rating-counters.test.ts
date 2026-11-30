import { describe, it, expect, afterAll } from 'vitest';
import { type Prisma } from '@prisma/client';
import { ulid } from 'ulid';
import { prisma } from '../src/client.js';

// Exercises the `reviews_product_rating` trigger of the `add_product_rating_counters` migration
// inside transactions that always roll back. Rows are self-contained (no dependency on the seed).
const rollback = new Error('rollback');

async function withRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>) {
  await expect(
    prisma.$transaction(async (tx) => {
      await fn(tx);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
}

async function makeProduct(tx: Prisma.TransactionClient) {
  const owner = await tx.user.create({
    data: { id: ulid(), email: `${ulid()}@test.local`, name: 'Owner' },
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
    data: { id: ulid(), vendorId: vendor.id, status: 'ACTIVE', basePriceAmount: 100_000n },
  });
}

async function makeSubOrder(tx: Prisma.TransactionClient, vendorId: string) {
  const customer = await tx.user.create({
    data: { id: ulid(), email: `${ulid()}@test.local`, name: 'Customer' },
  });
  const order = await tx.order.create({
    data: {
      id: ulid(),
      customerId: customer.id,
      currency: 'VND',
      itemsTotalAmount: 100_000n,
      shippingTotalAmount: 0n,
      grandTotalAmount: 100_000n,
      idempotencyKey: ulid(),
    },
  });
  const subOrder = await tx.subOrder.create({
    data: {
      id: ulid(),
      orderId: order.id,
      vendorId,
      status: 'DELIVERED',
      subtotalAmount: 100_000n,
      shippingAmount: 0n,
      currency: 'VND',
      shippingAddress: {},
    },
  });
  return { customerId: customer.id, subOrderId: subOrder.id };
}

async function review(
  tx: Prisma.TransactionClient,
  productId: string,
  vendorId: string,
  rating: number,
) {
  const { customerId, subOrderId } = await makeSubOrder(tx, vendorId);
  return tx.review.create({
    data: { id: ulid(), productId, authorId: customerId, subOrderId, rating },
  });
}

async function counters(tx: Prisma.TransactionClient, productId: string) {
  return tx.product.findUniqueOrThrow({
    where: { id: productId },
    select: { ratingCount: true, ratingSum: true },
  });
}

describe('products.rating_count / rating_sum (trigger reviews_product_rating)', () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('starts at zero and follows inserts, rating updates and deletes', async () => {
    await withRollback(async (tx) => {
      const product = await makeProduct(tx);
      expect(await counters(tx, product.id)).toEqual({ ratingCount: 0, ratingSum: 0 });

      const five = await review(tx, product.id, product.vendorId, 5);
      const three = await review(tx, product.id, product.vendorId, 3);
      expect(await counters(tx, product.id)).toEqual({ ratingCount: 2, ratingSum: 8 });

      await tx.review.update({ where: { id: three.id }, data: { rating: 4 } });
      expect(await counters(tx, product.id)).toEqual({ ratingCount: 2, ratingSum: 9 });

      await tx.review.update({ where: { id: three.id }, data: { body: 'edited text only' } });
      expect(await counters(tx, product.id)).toEqual({ ratingCount: 2, ratingSum: 9 });

      await tx.review.delete({ where: { id: five.id } });
      expect(await counters(tx, product.id)).toEqual({ ratingCount: 1, ratingSum: 4 });
    });
  });

  it('moves the rating when a review changes product', async () => {
    await withRollback(async (tx) => {
      const a = await makeProduct(tx);
      const b = await tx.product.create({
        data: { id: ulid(), vendorId: a.vendorId, status: 'ACTIVE', basePriceAmount: 1n },
      });
      const r = await review(tx, a.id, a.vendorId, 2);
      await tx.review.update({ where: { id: r.id }, data: { productId: b.id } });
      expect(await counters(tx, a.id)).toEqual({ ratingCount: 0, ratingSum: 0 });
      expect(await counters(tx, b.id)).toEqual({ ratingCount: 1, ratingSum: 2 });
    });
  });

  it('also fires under session_replication_role = replica (fixtures skipping FK checks)', async () => {
    await withRollback(async (tx) => {
      const product = await makeProduct(tx);
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      const id = ulid();
      // Author and sub-order do not exist: only possible because FK triggers are off in replica mode.
      await tx.$executeRaw`INSERT INTO reviews (id, product_id, author_id, sub_order_id, rating, updated_at)
        VALUES (${id}, ${product.id}, ${id}, ${id}, 4, now())`;
      expect(await counters(tx, product.id)).toEqual({ ratingCount: 1, ratingSum: 4 });
    });
  });
});
