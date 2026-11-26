import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import type { LiveChatMessage, LiveSessionId } from '@repo/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthUser } from '../../auth/auth.schemas';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { ALL_ROLES, Roles } from '../../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { trustedProxyHops } from '../../common/api-proxy';
import { clientIp } from '../../common/rate-limit';
import { ENV } from '../../config/config.module';
import type { Env } from '../../config/env';
import { BEARER_AUTH } from '../../openapi/openapi';
import { LiveSessionIdPipe } from '../live-params.pipe';
import { LiveChatService } from './live-chat.service';
import {
  ListLiveChatMessagesQueryDto,
  LiveChatMessageDto,
  SendLiveChatMessageDto,
  SendLiveReactionDto,
} from './live-realtime.dto';
import { LiveReactionsService } from './live-reactions.service';
import { LiveSseService } from './live-sse.service';

const SESSION_ID_PARAM = { name: 'id', description: 'Live session id (ULID)', type: String };

/** Storefront realtime: SSE event stream (public), chat and reactions (any signed-in user). */
@ApiTags('live')
@ApiParam(SESSION_ID_PARAM)
@Controller('live-sessions')
export class LiveRealtimeController {
  constructor(
    private readonly sse: LiveSseService,
    private readonly chat: LiveChatService,
    private readonly reactions: LiveReactionsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /**
   * `text/event-stream`; 404 unless the session is SCHEDULED/LIVE; 429 over the per-IP / total
   * stream caps, keyed on the same client IP as the rate limiter (`clientIp` + trusted hops) —
   * never `request.ip`, which is the spoofable leftmost X-Forwarded-For entry under `trustProxy`.
   */
  @ApiOperation({ summary: 'Realtime events of a SCHEDULED / LIVE session (Server-Sent Events)' })
  @ApiProduces('text/event-stream')
  @ApiResponse({ status: 200, description: '`event: <LiveEvent type>` + `data: <LiveEvent JSON>`' })
  @Get(':id/events')
  events(
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    return this.sse.stream(id, clientIp(request, trustedProxyHops(request, this.env)), reply);
  }

  @ApiOperation({ summary: 'Last chat messages of a public session, oldest first' })
  @ZodResponse({ status: 200, description: 'Chat messages', type: [LiveChatMessageDto] })
  @Get(':id/messages')
  messages(
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
    @Query() query: ListLiveChatMessagesQueryDto,
  ): Promise<LiveChatMessage[]> {
    return this.chat.history(id, query.limit);
  }

  /** 201 created, 200 replay of the same `clientMessageId`. */
  @ApiOperation({ summary: 'Send a chat message (LIVE only)' })
  @ApiBearerAuth(BEARER_AUTH)
  @ApiResponse({ status: 201, description: 'Created', type: LiveChatMessageDto })
  @ApiResponse({
    status: 200,
    description: 'Replay of the same clientMessageId',
    type: LiveChatMessageDto,
  })
  @Post(':id/messages')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ALL_ROLES)
  async sendMessage(
    @CurrentUser() user: AuthUser,
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
    @Body() body: SendLiveChatMessageDto,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const { message, isCreated } = await this.chat.send(user, id, body);
    await reply.code(isCreated ? 201 : 200).send(message);
  }

  @ApiOperation({ summary: 'Send a reaction (LIVE only)' })
  @ApiBearerAuth(BEARER_AUTH)
  @ApiAcceptedResponse({ description: 'Accepted (aggregated into reaction.burst)' })
  @Post(':id/reactions')
  @HttpCode(202)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ALL_ROLES)
  async react(
    @CurrentUser() user: AuthUser,
    @Param('id', LiveSessionIdPipe) id: LiveSessionId,
    @Body() body: SendLiveReactionDto,
  ): Promise<void> {
    await this.reactions.react(user, id, body.kind);
  }
}
