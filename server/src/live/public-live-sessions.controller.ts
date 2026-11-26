import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import type { LiveSessionId, PublicLiveSession, PublicLiveSessionDetail } from '@repo/core';
import { LocaleQueryDto } from '../catalog/catalog.dto';
import {
  ListLiveSessionsQueryDto,
  PublicLiveSessionDetailDto,
  PublicLiveSessionDto,
} from './live.dto';
import { LiveSessionIdPipe } from './live-params.pipe';
import { LiveSessionService } from './live-session.service';

/** Storefront reads — no auth. */
@ApiTags('live')
@Controller('live-sessions')
export class PublicLiveSessionsController {
  constructor(private readonly sessions: LiveSessionService) {}

  @ApiOperation({ summary: 'Public live sessions of one status (default LIVE), with their shop' })
  @ZodResponse({ status: 200, description: 'Up to 100 sessions', type: [PublicLiveSessionDto] })
  @Get()
  list(@Query() query: ListLiveSessionsQueryDto): Promise<PublicLiveSession[]> {
    return this.sessions.listPublic(query.status);
  }

  @ApiOperation({ summary: 'One public live session with its shop and line-up product cards' })
  @ApiParam({ name: 'id', description: 'Live session id (ULID)', type: String })
  @ZodResponse({ status: 200, description: 'The session', type: PublicLiveSessionDetailDto })
  @Get(':id')
  get(
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
    @Query() query: LocaleQueryDto,
  ): Promise<PublicLiveSessionDetail> {
    return this.sessions.getPublic(id, query.locale);
  }
}
