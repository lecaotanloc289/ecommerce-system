import {
  BankAccountVerifySchema,
  PlatformVendorBankAccountResponseSchema,
  PlatformVendorSchema,
  PlatformWithdrawalListQuerySchema,
  PlatformWithdrawalPageSchema,
  PlatformWithdrawalSchema,
  TaxWithholdingReportQuerySchema,
  TaxWithholdingReportSchema,
  VendorBankAccountResponseSchema,
  VendorBankAccountUpsertSchema,
  VendorIdSchema,
  VendorTaxpayerTypeUpdateSchema,
  VendorWithdrawalIdSchema,
  VendorWithdrawalListQuerySchema,
  VendorWithdrawalPageSchema,
  VendorWithdrawalSchema,
  WithdrawalCreateSchema,
  WithdrawalExportQuerySchema,
  WithdrawalMarkPaidSchema,
  WithdrawalRejectSchema,
  WithdrawalTransferFailedSchema,
} from '@repo/core';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

/** DTOs of the payouts controllers (T11.1; schemas live in `@repo/core/schemas/payout`). */
export class VendorBankAccountResponseDto extends createZodDto(VendorBankAccountResponseSchema) {}
export class VendorBankAccountUpsertDto extends createZodDto(VendorBankAccountUpsertSchema) {}
export class WithdrawalCreateDto extends createZodDto(WithdrawalCreateSchema) {}
export class VendorWithdrawalDto extends createZodDto(VendorWithdrawalSchema) {}
export class VendorWithdrawalPageDto extends createZodDto(VendorWithdrawalPageSchema) {}
export class VendorWithdrawalListQueryDto extends createZodDto(VendorWithdrawalListQuerySchema) {}
export class WithdrawalParamsDto extends createZodDto(z.object({ id: VendorWithdrawalIdSchema })) {}

export class PlatformWithdrawalDto extends createZodDto(PlatformWithdrawalSchema) {}
export class PlatformWithdrawalPageDto extends createZodDto(PlatformWithdrawalPageSchema) {}
export class PlatformWithdrawalListQueryDto extends createZodDto(
  PlatformWithdrawalListQuerySchema,
) {}
export class WithdrawalExportQueryDto extends createZodDto(WithdrawalExportQuerySchema) {}
export class WithdrawalRejectDto extends createZodDto(WithdrawalRejectSchema) {}
export class WithdrawalMarkPaidDto extends createZodDto(WithdrawalMarkPaidSchema) {}
export class WithdrawalTransferFailedDto extends createZodDto(WithdrawalTransferFailedSchema) {}

export class VendorParamsDto extends createZodDto(z.object({ id: VendorIdSchema })) {}
export class PlatformVendorBankAccountResponseDto extends createZodDto(
  PlatformVendorBankAccountResponseSchema,
) {}
export class BankAccountVerifyDto extends createZodDto(BankAccountVerifySchema) {}
export class VendorTaxpayerTypeUpdateDto extends createZodDto(VendorTaxpayerTypeUpdateSchema) {}
export class PayoutPlatformVendorDto extends createZodDto(PlatformVendorSchema) {}

export class TaxWithholdingReportQueryDto extends createZodDto(TaxWithholdingReportQuerySchema) {}
export class TaxWithholdingReportDto extends createZodDto(TaxWithholdingReportSchema) {}
