import { describe, expect, it } from 'vitest';
import { parseEnv } from '../src/env';
import { streamProviderConfig } from '../src/live/stream-provider';

const base = {
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/ecommerce',
  REDIS_URL: 'redis://localhost:6379',
  CRM_UNSUBSCRIBE_SECRET: 'x'.repeat(32),
};
const cloudflare = {
  LIVE_STREAM_PROVIDER: 'cloudflare',
  CLOUDFLARE_STREAM_ACCOUNT_ID: 'acc123',
  CLOUDFLARE_STREAM_API_TOKEN: 'token',
  CLOUDFLARE_STREAM_CUSTOMER_CODE: 'abc123',
};

describe('parseEnv — live shopping', () => {
  it('defaults to the fake provider (also for an empty string)', () => {
    expect(streamProviderConfig(parseEnv(base))).toEqual({ provider: 'fake' });
    expect(parseEnv({ ...base, LIVE_STREAM_PROVIDER: '' }).LIVE_STREAM_PROVIDER).toBe('fake');
  });

  it('rejects the fake provider in production (explicit or defaulted)', () => {
    expect(() =>
      parseEnv({ ...base, NODE_ENV: 'production', LIVE_STREAM_PROVIDER: 'fake' }),
    ).toThrow(/LIVE_STREAM_PROVIDER: the fake stream provider is not allowed in production/);
    expect(() => parseEnv({ ...base, NODE_ENV: 'production' })).toThrow(/LIVE_STREAM_PROVIDER/);
  });

  it('accepts cloudflare in production when every Cloudflare var is set', () => {
    const env = parseEnv({ ...base, ...cloudflare, NODE_ENV: 'production' });
    expect(streamProviderConfig(env)).toEqual({
      provider: 'cloudflare',
      accountId: 'acc123',
      apiToken: 'token',
      customerCode: 'abc123',
    });
  });

  it('requires every Cloudflare var when provider = cloudflare (empty string = unset)', () => {
    let message = '';
    try {
      parseEnv({ ...base, LIVE_STREAM_PROVIDER: 'cloudflare', CLOUDFLARE_STREAM_API_TOKEN: '' });
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toContain('CLOUDFLARE_STREAM_ACCOUNT_ID: required when');
    expect(message).toContain('CLOUDFLARE_STREAM_API_TOKEN: required when');
    expect(message).toContain('CLOUDFLARE_STREAM_CUSTOMER_CODE: required when');
  });

  it('rejects an unknown provider', () => {
    expect(() => parseEnv({ ...base, LIVE_STREAM_PROVIDER: 'mux' })).toThrow(
      /LIVE_STREAM_PROVIDER/,
    );
  });
});
