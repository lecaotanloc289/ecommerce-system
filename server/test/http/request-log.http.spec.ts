import { Writable } from 'node:stream';
import { Controller, Get, Query } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { LoggerModule } from 'nestjs-pino';
import { serializeRequest } from '../../src/common/log-redaction';

/**
 * The request log through the real wiring (nestjs-pino → pino-http on Fastify, `serializers.req`
 * as in `pinoHttpOptions`): Nest's Fastify middleware layer copies the parsed query onto the raw
 * request, so the serializer must redact the url and drop `query`, while the handler still
 * receives the real values.
 */
@Controller('auth/google')
class CallbackController {
  @Get('callback')
  callback(@Query('code') code: string, @Query('state') state: string) {
    return { code, state };
  }
}

describe('request log redaction (HTTP)', () => {
  let app: NestFastifyApplication;
  const lines: string[] = [];

  beforeAll(async () => {
    const stream = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const moduleRef = await Test.createTestingModule({
      imports: [
        LoggerModule.forRoot({ pinoHttp: [{ serializers: { req: serializeRequest } }, stream] }),
      ],
      controllers: [CallbackController],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('never writes the OAuth code or state, in the url or the parsed query', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/auth/google/callback?state=web.s3cr3tstate&code=4/0Asecretcode&scope=email',
    });
    // the handler still sees the real values
    expect(res.json()).toEqual({ code: '4/0Asecretcode', state: 'web.s3cr3tstate' });

    const log = lines.join('');
    expect(log).toContain('/auth/google/callback');
    expect(log).not.toContain('s3cr3tstate');
    expect(log).not.toContain('secretcode');
    expect(log).toContain('scope=email');
    expect(log).not.toContain('"query"');
  });

  it('never writes the CRM one-click unsubscribe token either', async () => {
    lines.length = 0;
    await app.inject({ method: 'GET', url: '/auth/google/callback?token=unsubs3cr3t&code=x' });
    const log = lines.join('');
    expect(log).toContain('/auth/google/callback');
    expect(log).not.toContain('unsubs3cr3t');
  });
});
