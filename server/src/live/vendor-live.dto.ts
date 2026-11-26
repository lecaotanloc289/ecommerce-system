import {
  LiveChatMessageSchema,
  LiveIngestCredentialsSchema,
  VendorLiveSessionSchema,
} from '@repo/core';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

// Response DTOs of the vendor + platform live routes and of the chat history the vendor studio
// reads (OpenAPI → @repo/sdk); core schemas only.
export class VendorLiveSessionDto extends createZodDto(VendorLiveSessionSchema) {}
export class VendorLiveSessionListDto extends createZodDto(z.array(VendorLiveSessionSchema)) {}
export class LiveIngestCredentialsDto extends createZodDto(LiveIngestCredentialsSchema) {}
export class LiveChatMessageListDto extends createZodDto(z.array(LiveChatMessageSchema)) {}

/** Path params are parsed by the live pipes (malformed id → 404); this only documents them. */
export const LIVE_SESSION_ID_PARAM = {
  name: 'id',
  type: String,
  description: 'Live session id (ULID)',
} as const;
export const PRODUCT_ID_PARAM = { name: 'productId', type: String } as const;
