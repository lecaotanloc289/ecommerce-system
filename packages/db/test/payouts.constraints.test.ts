import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { WithdrawalStatus } from '@prisma/client';
import { prisma } from '../src/client.js';
import { SEED_IDS } from '../src/seed-ids.js';

// DB backstops of T11.1 (G2 / G3): one open withdrawal per vendor (partial unique index), positive
// amounts and bounded withholding settings (CHECKs). Rows are created on the seeded vendors and
// removed after each test.

const created: string[] = [];

function withdrawal(
  status: WithdrawalStatus,
  amount = 100_000n,
  vendorId: string = SEED_IDS.vendorB,
) {
  const id = ulid();
  created.push(id);
  return prisma.vendorWithdrawal.create({
    data: {
      id,
      vendorId,
      status,
      amount,
      currency: 'VND',
      bankName: 'VCB',
      bankAccountNumber: '0123456789',
      bankAccountHolder: 'NGUYEN VAN B',
      requestedById: SEED_IDS.vendorBOwner,
    },
  });
}

describe('vendor withdrawal + tax DB invariants', () => {
  afterEach(async () => {
    await prisma.vendorWithdrawal.deleteMany({ where: { id: { in: created } } });
    created.length = 0;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('rejects a second open (REQUESTED / APPROVED) withdrawal for the same vendor', async () => {
    await withdrawal(WithdrawalStatus.REQUESTED);
    await expect(withdrawal(WithdrawalStatus.APPROVED)).rejects.toMatchObject({ code: 'P2002' });
  });

  it('allows closed withdrawals next to an open one, and open ones of other vendors', async () => {
    await withdrawal(WithdrawalStatus.APPROVED);
    await expect(withdrawal(WithdrawalStatus.PAID)).resolves.toBeDefined();
    await expect(withdrawal(WithdrawalStatus.REJECTED)).resolves.toBeDefined();
    await expect(withdrawal(WithdrawalStatus.CANCELLED)).resolves.toBeDefined();
    await expect(
      withdrawal(WithdrawalStatus.REQUESTED, 100_000n, SEED_IDS.vendorA),
    ).resolves.toBeDefined();
  });

  it('rejects a zero or negative amount (CHECK)', async () => {
    await expect(withdrawal(WithdrawalStatus.PAID, 0n)).rejects.toThrow(
      /vendor_withdrawals_amount_positive_check/,
    );
    await expect(withdrawal(WithdrawalStatus.PAID, -1n)).rejects.toThrow(
      /vendor_withdrawals_amount_positive_check/,
    );
  });

  it('bounds the withholding settings (CHECK; the refused updates write nothing)', async () => {
    const settings = await prisma.platformSettings.findFirstOrThrow({ select: { id: true } });
    await expect(
      prisma.platformSettings.update({
        where: { id: settings.id },
        data: { vatWithholdBps: 10_001 },
      }),
    ).rejects.toThrow(/platform_settings_withhold_bps_check/);
    await expect(
      prisma.platformSettings.update({
        where: { id: settings.id },
        data: { minWithdrawalAmount: -1n },
      }),
    ).rejects.toThrow(/platform_settings_min_withdrawal_check/);
  });

  it('defaults: new vendors are HOUSEHOLD (older ones NULL), settings withhold 1% VAT + 0.5% PIT, min 100 000 VND', async () => {
    const vendor = await prisma.vendor.findUniqueOrThrow({
      where: { id: SEED_IDS.vendorA },
      select: { taxpayerType: true },
    });
    expect(vendor.taxpayerType).toBe('HOUSEHOLD');
    // Nullable with a default: rows that predate the migration stay NULL (not confirmed — the
    // payout job holds them) instead of being filled with a guessed HOUSEHOLD.
    const [column] = await prisma.$queryRaw<{ isNullable: string; columnDefault: string | null }[]>`
      SELECT is_nullable AS "isNullable", column_default AS "columnDefault"
      FROM information_schema.columns
      WHERE table_name = 'vendors' AND column_name = 'taxpayer_type'`;
    expect(column).toEqual({ isNullable: 'YES', columnDefault: `'HOUSEHOLD'::"TaxpayerType"` });
    const settings = await prisma.platformSettings.findFirstOrThrow({
      select: {
        vatWithholdBps: true,
        pitWithholdBps: true,
        minWithdrawalAmount: true,
        minWithdrawalCurrency: true,
      },
    });
    expect(settings).toEqual({
      vatWithholdBps: 100,
      pitWithholdBps: 50,
      minWithdrawalAmount: 100_000n,
      minWithdrawalCurrency: 'VND',
    });
  });
});
