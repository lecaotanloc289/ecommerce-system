import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import type { OpenAPIObject } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../../src/auth/guards/jwt-auth.guard';
import { PlatformRoleGuard } from '../../src/auth/guards/platform-role.guard';
import { ENV } from '../../src/config/config.module';
import { RolesGuard } from '../../src/auth/guards/roles.guard';
import { LiveSessionService } from '../../src/live/live-session.service';
import { PlatformLiveSessionsController } from '../../src/live/platform-live-sessions.controller';
import { LiveChatService } from '../../src/live/realtime/live-chat.service';
import { LiveReactionsService } from '../../src/live/realtime/live-reactions.service';
import { LiveRealtimeController } from '../../src/live/realtime/live-realtime.controller';
import { LiveSseService } from '../../src/live/realtime/live-sse.service';
import { VendorLiveModerationController } from '../../src/live/realtime/vendor-live-moderation.controller';
import { VendorLiveSessionsController } from '../../src/live/vendor-live-sessions.controller';
import { buildOpenApiDocument } from '../../src/openapi/openapi';

const allow = { canActivate: () => true };

/**
 * The admin live studio (and its chat history read) calls these routes through the typed `@repo/sdk`: each must document its
 * path params and response schema, or the generated client cannot type the call.
 */
describe('live vendor / platform routes in OpenAPI', () => {
  let app: NestFastifyApplication;
  let doc: OpenAPIObject;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        VendorLiveSessionsController,
        PlatformLiveSessionsController,
        VendorLiveModerationController,
        LiveRealtimeController,
      ],
      providers: [
        { provide: LiveSessionService, useValue: {} },
        { provide: LiveChatService, useValue: {} },
        { provide: LiveSseService, useValue: {} },
        { provide: LiveReactionsService, useValue: {} },
        { provide: ENV, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(allow)
      .overrideGuard(RolesGuard)
      .useValue(allow)
      .overrideGuard(PlatformRoleGuard)
      .useValue(allow)
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('v1');
    await app.init();
    doc = buildOpenApiDocument(app);
  });

  afterAll(() => app.close());

  const operation = (method: 'get' | 'post' | 'put', path: string) => {
    const op = doc.paths[path]?.[method];
    if (!op) throw new Error(`${method.toUpperCase()} ${path} is not documented`);
    return op;
  };
  const pathParams = (method: 'get' | 'post' | 'put', path: string) =>
    (operation(method, path).parameters ?? [])
      .flatMap((param) => ('in' in param && param.in === 'path' ? [param.name] : []))
      .sort();
  const responseRef = (method: 'get' | 'post' | 'put', path: string, status: string) => {
    const response = operation(method, path).responses[status];
    return response && 'content' in response
      ? JSON.stringify(response.content?.['application/json']?.schema)
      : undefined;
  };

  it.each([
    ['get', '/v1/vendor/live-sessions/{id}', ['id']],
    ['get', '/v1/vendor/live-sessions/{id}/ingest-credentials', ['id']],
    ['put', '/v1/vendor/live-sessions/{id}/products', ['id']],
    ['post', '/v1/vendor/live-sessions/{id}/products/{productId}/pin', ['id', 'productId']],
    ['post', '/v1/vendor/live-sessions/{id}/products/{productId}/unpin', ['id', 'productId']],
    ['post', '/v1/vendor/live-sessions/{id}/go-live', ['id']],
    ['post', '/v1/vendor/live-sessions/{id}/end', ['id']],
    ['post', '/v1/vendor/live-sessions/{id}/cancel', ['id']],
    ['post', '/v1/vendor/live-sessions/{id}/messages/{messageId}/delete', ['id', 'messageId']],
    ['post', '/v1/vendor/live-sessions/{id}/mutes', ['id']],
    ['post', '/v1/vendor/live-sessions/{id}/mutes/{userId}/unmute', ['id', 'userId']],
    ['post', '/v1/platform/live-sessions/{id}/terminate', ['id']],
    ['get', '/v1/live-sessions/{id}/messages', ['id']],
  ] as const)('%s %s documents its path params', (method, path, params) => {
    expect(pathParams(method, path)).toEqual([...params].sort());
  });

  it('documents the response schemas', () => {
    expect(responseRef('get', '/v1/vendor/live-sessions', '200')).toContain(
      'VendorLiveSessionListDto',
    );
    expect(responseRef('post', '/v1/vendor/live-sessions', '201')).toContain(
      'VendorLiveSessionDto',
    );
    expect(responseRef('post', '/v1/vendor/live-sessions', '200')).toContain(
      'VendorLiveSessionDto',
    );
    expect(responseRef('get', '/v1/vendor/live-sessions/{id}/ingest-credentials', '200')).toContain(
      'LiveIngestCredentialsDto',
    );
    expect(responseRef('post', '/v1/vendor/live-sessions/{id}/go-live', '200')).toContain(
      'VendorLiveSessionDto',
    );
    expect(responseRef('get', '/v1/platform/live-sessions', '200')).toContain(
      'VendorLiveSessionListDto',
    );
    expect(responseRef('get', '/v1/live-sessions/{id}/messages', '200')).toContain(
      'LiveChatMessageDto',
    );
    expect(operation('post', '/v1/vendor/live-sessions/{id}/mutes').responses['204']).toBeDefined();
  });

  it('requires an Idempotency-Key on create', () => {
    const header = (operation('post', '/v1/vendor/live-sessions').parameters ?? []).find(
      (param) => 'in' in param && param.in === 'header' && param.name === 'Idempotency-Key',
    );
    expect(header && 'required' in header ? header.required : false).toBe(true);
  });
});
