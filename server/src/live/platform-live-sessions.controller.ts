import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { type LiveSessionId, Role, type VendorLiveSession } from '@repo/core';
import { ZodResponse } from 'nestjs-zod';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlatformRoleGuard } from '../auth/guards/platform-role.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { BEARER_AUTH } from '../openapi/openapi';
import { ListLiveSessionsQueryDto, TerminateLiveSessionDto } from './live.dto';
import { LiveSessionIdPipe } from './live-params.pipe';
import { LiveSessionService } from './live-session.service';
import {
  LIVE_SESSION_ID_PARAM,
  VendorLiveSessionDto,
  VendorLiveSessionListDto,
} from './vendor-live.dto';

/** Platform moderation across all vendors. */
@ApiTags('platform-live')
@ApiBearerAuth(BEARER_AUTH)
@Controller('platform/live-sessions')
@UseGuards(JwtAuthGuard, RolesGuard, PlatformRoleGuard)
@Roles(Role.PLATFORM_STAFF, Role.PLATFORM_ADMIN)
export class PlatformLiveSessionsController {
  constructor(private readonly sessions: LiveSessionService) {}

  @ApiOperation({ summary: 'Live sessions of every vendor (max 100, newest first)' })
  @ZodResponse({ status: 200, description: 'Live sessions', type: VendorLiveSessionListDto })
  @Get()
  list(@Query() query: ListLiveSessionsQueryDto): Promise<VendorLiveSession[]> {
    return this.sessions.listForPlatform(query.status);
  }

  @ApiOperation({
    summary: 'Terminate a live broadcast (LIVE → ENDED TERMINATED, reason → endNote)',
  })
  @ApiParam(LIVE_SESSION_ID_PARAM)
  @ZodResponse({ status: 200, description: 'The live session', type: VendorLiveSessionDto })
  @Post(':id/terminate')
  @HttpCode(200)
  terminate(
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
    @Body() body: TerminateLiveSessionDto,
  ): Promise<VendorLiveSession> {
    return this.sessions.terminate(id, body.reason);
  }
}
