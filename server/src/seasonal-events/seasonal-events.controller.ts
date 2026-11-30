import { Body, Controller, Get, HttpCode, Param, Put, Query, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type {
  SeasonalEventPublicList,
  SeasonalEventSetting,
  SeasonalEventSettingList,
} from '@repo/core';
import { ZodResponse } from 'nestjs-zod';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlatformRoleGuard } from '../auth/guards/platform-role.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { LocaleQueryDto } from '../catalog/catalog.dto';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import { BEARER_AUTH } from '../openapi/openapi';
import { IDEMPOTENCY_HEADER } from '../platform/platform.headers';
import {
  SeasonalEventParamsDto,
  SeasonalEventPublicListDto,
  SeasonalEventSettingDto,
  SeasonalEventSettingListDto,
  SeasonalEventSettingUpdateDto,
} from './seasonal-events.dto';
import { SeasonalEventsService } from './seasonal-events.service';

/**
 * The storefront reads this list in the browser on every full page load. It is the same for every
 * visitor (no auth, no cookies; it varies only by the URL's `locale`), so browsers may reuse it for
 * five minutes: an admin's on / off switch reaches visitors within that window. CORS adds
 * `Vary: Origin`.
 */
export const SEASONAL_EVENTS_CACHE_CONTROL = 'public, max-age=300';

@ApiTags('catalog')
@Controller('seasonal-events')
export class SeasonalEventsPublicController {
  constructor(private readonly events: SeasonalEventsService) {}

  @ApiOperation({
    summary: 'Enabled seasonal events with their featured categories (public)',
    description:
      'An event missing from the list is switched off. `categories` are in the admin order, ' +
      'resolved to `locale`; empty = nothing featured (the storefront falls back to top-rated).',
  })
  @ZodResponse({ status: 200, type: SeasonalEventPublicListDto })
  @Get()
  async list(
    @Query() query: LocaleQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<SeasonalEventPublicList> {
    const list = await this.events.listPublic(query.locale);
    // Set on success only (`@Header` would also mark a 422 / 5xx cacheable).
    reply.header('cache-control', SEASONAL_EVENTS_CACHE_CONTROL);
    return list;
  }
}

@ApiTags('platform')
@ApiBearerAuth(BEARER_AUTH)
@Controller('platform/seasonal-events')
@UseGuards(JwtAuthGuard, RolesGuard, PlatformRoleGuard)
@Roles('PLATFORM_ADMIN')
export class PlatformSeasonalEventsController {
  constructor(private readonly events: SeasonalEventsService) {}

  @ApiOperation({ summary: 'Setting of every calendar event (stored or defaults)' })
  @ZodResponse({ status: 200, type: SeasonalEventSettingListDto })
  @Get()
  list(): Promise<SeasonalEventSettingList> {
    return this.events.list();
  }

  @ApiOperation({ summary: 'Setting of one event; unknown event id → 422' })
  @ZodResponse({ status: 200, type: SeasonalEventSettingDto })
  @Get(':eventId')
  get(@Param() params: SeasonalEventParamsDto): Promise<SeasonalEventSetting> {
    return this.events.get(params.eventId);
  }

  @ApiOperation({
    summary: 'Replace one event setting: on/off + featured categories (admin only)',
    description:
      'Up to 8 distinct category ids, kept in the given order; an id that is not an existing ' +
      'category → 422 `common.error.validation-failed {field: categoryIds}`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The stored setting', type: SeasonalEventSettingDto })
  @Put(':eventId')
  @HttpCode(200)
  @Idempotent()
  update(
    @CurrentUser() user: AuthUser,
    @Param() params: SeasonalEventParamsDto,
    @Body() body: SeasonalEventSettingUpdateDto,
  ): Promise<SeasonalEventSetting> {
    return this.events.update(user.id, params.eventId, body);
  }
}
