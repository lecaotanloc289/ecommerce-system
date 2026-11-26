import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import {
  type LiveIngestCredentials,
  type LiveSessionId,
  type ProductId,
  Role,
  type VendorLiveSession,
} from '@repo/core';
import type { FastifyReply } from 'fastify';
import { ZodResponse } from 'nestjs-zod';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { BEARER_AUTH } from '../openapi/openapi';
import {
  CreateLiveSessionDto,
  ListLiveSessionsQueryDto,
  ReplaceLiveSessionProductsDto,
} from './live.dto';
import { LiveSessionIdPipe, ProductIdPipe } from './live-params.pipe';
import { LiveSessionService } from './live-session.service';
import {
  LIVE_SESSION_ID_PARAM,
  LiveIngestCredentialsDto,
  PRODUCT_ID_PARAM,
  VendorLiveSessionDto,
  VendorLiveSessionListDto,
} from './vendor-live.dto';

/** Vendor broadcast management (decision D4: owners and staff). Scope = the caller's vendor. */
@ApiTags('vendor-live')
@ApiBearerAuth(BEARER_AUTH)
@Controller('vendor/live-sessions')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.VENDOR_OWNER, Role.VENDOR_STAFF)
export class VendorLiveSessionsController {
  constructor(private readonly sessions: LiveSessionService) {}

  /** 201 on create, 200 on an idempotent replay (same `Idempotency-Key`). */
  @ApiOperation({ summary: 'Create (schedule) a live session' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Client-generated ULID; a retry with the same key replays the first response.',
  })
  @ApiResponse({ status: 201, description: 'Created', type: VendorLiveSessionDto.Output })
  @ApiResponse({ status: 200, description: 'Idempotent replay', type: VendorLiveSessionDto.Output })
  @Post()
  async create(
    @CurrentUser() user: AuthUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: CreateLiveSessionDto,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const { session, isCreated } = await this.sessions.create(user, idempotencyKey, body);
    await reply.code(isCreated ? 201 : 200).send(session);
  }

  @ApiOperation({ summary: 'Own live sessions (max 100, newest first)' })
  @ZodResponse({ status: 200, description: 'Live sessions', type: VendorLiveSessionListDto })
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: ListLiveSessionsQueryDto,
  ): Promise<VendorLiveSession[]> {
    return this.sessions.listForVendor(user, query.status);
  }

  @ApiOperation({ summary: 'One own live session' })
  @ApiParam(LIVE_SESSION_ID_PARAM)
  @ZodResponse({ status: 200, description: 'The live session', type: VendorLiveSessionDto })
  @Get(':id')
  get(
    @CurrentUser() user: AuthUser,
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
  ): Promise<VendorLiveSession> {
    return this.sessions.getForVendor(user, id);
  }

  @ApiOperation({ summary: 'RTMPS URL + stream key (never cache, never log)' })
  @ApiParam(LIVE_SESSION_ID_PARAM)
  @ZodResponse({ status: 200, description: 'Ingest credentials', type: LiveIngestCredentialsDto })
  @Get(':id/ingest-credentials')
  @Header('Cache-Control', 'no-store')
  ingestCredentials(
    @CurrentUser() user: AuthUser,
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
  ): Promise<LiveIngestCredentials> {
    return this.sessions.getIngestCredentials(user, id);
  }

  @ApiOperation({ summary: 'Replace the line-up (array order = position)' })
  @ApiParam(LIVE_SESSION_ID_PARAM)
  @ZodResponse({ status: 200, description: 'The live session', type: VendorLiveSessionDto })
  @Put(':id/products')
  replaceProducts(
    @CurrentUser() user: AuthUser,
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
    @Body() body: ReplaceLiveSessionProductsDto,
  ): Promise<VendorLiveSession> {
    return this.sessions.replaceProducts(user, id, body);
  }

  @ApiOperation({ summary: 'Pin a line-up product' })
  @ApiParam(LIVE_SESSION_ID_PARAM)
  @ApiParam(PRODUCT_ID_PARAM)
  @ZodResponse({ status: 200, description: 'The live session', type: VendorLiveSessionDto })
  @Post(':id/products/:productId/pin')
  @HttpCode(200)
  pin(
    @CurrentUser() user: AuthUser,
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
    @Param('productId', ProductIdPipe) productId: ProductId,
  ): Promise<VendorLiveSession> {
    return this.sessions.pinProduct(user, id, productId);
  }

  @ApiOperation({ summary: 'Unpin a line-up product' })
  @ApiParam(LIVE_SESSION_ID_PARAM)
  @ApiParam(PRODUCT_ID_PARAM)
  @ZodResponse({ status: 200, description: 'The live session', type: VendorLiveSessionDto })
  @Post(':id/products/:productId/unpin')
  @HttpCode(200)
  unpin(
    @CurrentUser() user: AuthUser,
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
    @Param('productId', ProductIdPipe) productId: ProductId,
  ): Promise<VendorLiveSession> {
    return this.sessions.unpinProduct(user, id, productId);
  }

  @ApiOperation({ summary: 'Go live (SCHEDULED → LIVE, encoder connected)' })
  @ApiParam(LIVE_SESSION_ID_PARAM)
  @ZodResponse({ status: 200, description: 'The live session', type: VendorLiveSessionDto })
  @Post(':id/go-live')
  @HttpCode(200)
  goLive(
    @CurrentUser() user: AuthUser,
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
  ): Promise<VendorLiveSession> {
    return this.sessions.goLive(user, id);
  }

  @ApiOperation({ summary: 'End the broadcast (LIVE → ENDED)' })
  @ApiParam(LIVE_SESSION_ID_PARAM)
  @ZodResponse({ status: 200, description: 'The live session', type: VendorLiveSessionDto })
  @Post(':id/end')
  @HttpCode(200)
  end(
    @CurrentUser() user: AuthUser,
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
  ): Promise<VendorLiveSession> {
    return this.sessions.end(user, id);
  }

  @ApiOperation({ summary: 'Cancel a scheduled session (SCHEDULED → CANCELLED)' })
  @ApiParam(LIVE_SESSION_ID_PARAM)
  @ZodResponse({ status: 200, description: 'The live session', type: VendorLiveSessionDto })
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(
    @CurrentUser() user: AuthUser,
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
  ): Promise<VendorLiveSession> {
    return this.sessions.cancel(user, id);
  }
}
