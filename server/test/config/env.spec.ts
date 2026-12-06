import { testEnv } from '../helpers';

describe('parseEnv', () => {
  it('parses a valid environment with Golden Rule #5 TTL defaults', () => {
    const env = testEnv();
    expect(env.JWT_ACCESS_TTL).toBe(15 * 60);
    expect(env.JWT_REFRESH_TTL).toBe(30 * 86_400);
    expect(env.PORT).toBe(3001);
  });

  it('parses durations', () => {
    expect(testEnv({ JWT_ACCESS_TTL: '90s', JWT_REFRESH_TTL: '12h' })).toMatchObject({
      JWT_ACCESS_TTL: 90,
      JWT_REFRESH_TTL: 12 * 3600,
    });
    expect(() => testEnv({ JWT_ACCESS_TTL: '15 minutes' })).toThrow(/JWT_ACCESS_TTL/);
  });

  it('defaults rate limits to 100 / 20 requests per minute and validates them', () => {
    expect(testEnv()).toMatchObject({
      RATE_LIMIT_MAX: 100,
      RATE_LIMIT_STRICT_MAX: 20,
      RATE_LIMIT_WINDOW: 60,
      TRUSTED_PROXY_HOPS: 0,
    });
    expect(testEnv({ TRUSTED_PROXY_HOPS: '0' }).TRUSTED_PROXY_HOPS).toBe(0);
    expect(() => testEnv({ TRUSTED_PROXY_HOPS: '-1' })).toThrow(/TRUSTED_PROXY_HOPS/);
    expect(testEnv({ RATE_LIMIT_MAX: '500', RATE_LIMIT_WINDOW: '10s' })).toMatchObject({
      RATE_LIMIT_MAX: 500,
      RATE_LIMIT_WINDOW: 10,
    });
    expect(() => testEnv({ RATE_LIMIT_STRICT_MAX: '0' })).toThrow(/RATE_LIMIT_STRICT_MAX/);
  });

  it('treats empty values as missing and lists every bad key', () => {
    expect(() => testEnv({ GOOGLE_OAUTH_CLIENT_ID: '', REDIS_URL: 'nope' })).toThrow(
      /GOOGLE_OAUTH_CLIENT_ID[\s\S]*REDIS_URL|REDIS_URL[\s\S]*GOOGLE_OAUTH_CLIENT_ID/,
    );
  });

  it('rejects short or identical JWT secrets', () => {
    expect(() => testEnv({ JWT_ACCESS_SECRET: 'short' })).toThrow(/JWT_ACCESS_SECRET/);
    const same = 'x'.repeat(40);
    expect(() => testEnv({ JWT_ACCESS_SECRET: same, JWT_REFRESH_SECRET: same })).toThrow(
      /must differ/,
    );
  });

  it('requires a 32+ char CRM_UNSUBSCRIBE_SECRET and rejects its placeholder in production', () => {
    expect(() => testEnv({ CRM_UNSUBSCRIBE_SECRET: 'short' })).toThrow(/CRM_UNSUBSCRIBE_SECRET/);
    const placeholder = 'change-me-crm-unsubscribe-32-byte-random';
    expect(() => testEnv({ CRM_UNSUBSCRIBE_SECRET: placeholder })).not.toThrow();
    expect(() => testEnv({ CRM_UNSUBSCRIBE_SECRET: placeholder, NODE_ENV: 'production' })).toThrow(
      /CRM_UNSUBSCRIBE_SECRET/,
    );
  });

  it('SSR_CLIENT_KEY is optional outside production, 32+ chars, and never a placeholder in production', () => {
    expect(testEnv().SSR_CLIENT_KEY).toBeUndefined();
    expect(testEnv({ SSR_CLIENT_KEY: '' }).SSR_CLIENT_KEY).toBeUndefined();
    expect(() => testEnv({ SSR_CLIENT_KEY: 'short' })).toThrow(/SSR_CLIENT_KEY/);
    const key = 'ssr-client-key-0123456789abcdef-0123';
    expect(testEnv({ SSR_CLIENT_KEY: key }).SSR_CLIENT_KEY).toBe(key);
    // `openssl rand -base64 32` output (+, /, =) is accepted.
    const base64 = 'AAAA+BBBB/CCCC+DDDD/EEEE+FFFF/GGGG+HHHH/III=';
    expect(testEnv({ SSR_CLIENT_KEY: base64 }).SSR_CLIENT_KEY).toBe(base64);
    // It is compared with an HTTP header value: whitespace or non-ASCII could never match.
    for (const unsendable of [`${key}\n`, `${key.slice(0, 10)} ${key.slice(10)}`, `mật-${key}`]) {
      expect(() => testEnv({ SSR_CLIENT_KEY: unsendable })).toThrow(/SSR_CLIENT_KEY/);
    }
    const placeholder = 'change-me-ssr-client-key-32-byte-random';
    expect(() => testEnv({ SSR_CLIENT_KEY: placeholder })).not.toThrow();
    expect(() => testEnv({ SSR_CLIENT_KEY: placeholder, NODE_ENV: 'production' })).toThrow(
      /Placeholder SSR_CLIENT_KEY/,
    );
  });

  it('API_PROXY_SECRET: no placeholder in production, never equal to SSR_CLIENT_KEY', () => {
    const placeholder = 'change-me-api-proxy-secret-32-byte-random';
    expect(() => testEnv({ API_PROXY_SECRET: placeholder })).not.toThrow();
    expect(() =>
      testEnv({
        API_PROXY_SECRET: placeholder,
        NODE_ENV: 'production',
        OAUTH_CALLBACK_ORIGIN_WEB: 'https://shop.example.com',
        OAUTH_CALLBACK_ORIGIN_ADMIN: 'https://admin.example.com',
      }),
    ).toThrow(/Placeholder API_PROXY_SECRET/);
    const shared = 'shared-secret-0123456789abcdef-0123456';
    expect(() => testEnv({ API_PROXY_SECRET: shared, SSR_CLIENT_KEY: shared })).toThrow(
      /must differ/,
    );
  });

  it('rejects placeholder secrets in production only', () => {
    const placeholders = {
      JWT_ACCESS_SECRET: 'change-me-access-32-byte-random-base64',
      JWT_REFRESH_SECRET: 'change-me-refresh-32-byte-random-base64',
    };
    expect(() => testEnv(placeholders)).not.toThrow();
    expect(() => testEnv({ ...placeholders, NODE_ENV: 'production' })).toThrow(/Placeholder/);
  });

  it('defaults the per-app OAuth callback origins to the local API and requires real ones in production', () => {
    expect(testEnv()).toMatchObject({
      OAUTH_CALLBACK_ORIGIN_WEB: 'http://localhost:3001',
      OAUTH_CALLBACK_ORIGIN_ADMIN: 'http://localhost:3001',
    });
    expect(() => testEnv({ OAUTH_CALLBACK_ORIGIN_ADMIN: 'not a url' })).toThrow(
      /OAUTH_CALLBACK_ORIGIN_ADMIN/,
    );
    expect(() =>
      testEnv({ NODE_ENV: 'production', OAUTH_CALLBACK_ORIGIN_WEB: 'https://shop.example.com' }),
    ).toThrow(/OAUTH_CALLBACK_ORIGIN_WEB and OAUTH_CALLBACK_ORIGIN_ADMIN/);
  });

  it('keeps API_PROXY_SECRET optional outside production but at least 32 characters', () => {
    expect(testEnv().API_PROXY_SECRET).toBeUndefined();
    expect(testEnv({ API_PROXY_SECRET: 'p'.repeat(32) }).API_PROXY_SECRET).toHaveLength(32);
    expect(() => testEnv({ API_PROXY_SECRET: 'short' })).toThrow(/API_PROXY_SECRET/);
  });

  it('requires API_PROXY_SECRET in production (browsers only arrive through the /v1 proxies)', () => {
    expect(() => testEnv({ NODE_ENV: 'production' })).toThrow(
      /API_PROXY_SECRET is required in production/,
    );
  });

  it('requires SSR_CLIENT_KEY in production (else every SSR read shares the Worker egress bucket)', () => {
    expect(() => testEnv({ NODE_ENV: 'production' })).toThrow(
      /SSR_CLIENT_KEY is required in production/,
    );
    expect(() =>
      testEnv({ NODE_ENV: 'production', SSR_CLIENT_KEY: 'ssr-client-key-0123456789abcdef-0123' }),
    ).not.toThrow(/SSR_CLIENT_KEY/);
  });

  describe('live streaming', () => {
    const cloudflare = {
      LIVE_STREAM_PROVIDER: 'cloudflare',
      CLOUDFLARE_STREAM_ACCOUNT_ID: 'account',
      CLOUDFLARE_STREAM_API_TOKEN: 'token',
      CLOUDFLARE_STREAM_CUSTOMER_CODE: 'abc123',
      CLOUDFLARE_STREAM_WEBHOOK_SECRET: 'stream-secret',
      CLOUDFLARE_NOTIFICATIONS_WEBHOOK_SECRET: 'notifications-secret',
    };

    it('defaults to the fake provider outside production', () => {
      expect(testEnv().LIVE_STREAM_PROVIDER).toBe('fake');
    });

    it('accepts a complete cloudflare configuration', () => {
      expect(testEnv(cloudflare)).toMatchObject(cloudflare);
    });

    it('requires every Cloudflare var when the provider is cloudflare', () => {
      const { CLOUDFLARE_STREAM_API_TOKEN: _token, ...rest } = cloudflare;
      expect(() => testEnv({ ...rest, CLOUDFLARE_NOTIFICATIONS_WEBHOOK_SECRET: '' })).toThrow(
        /CLOUDFLARE_STREAM_API_TOKEN[\s\S]*CLOUDFLARE_NOTIFICATIONS_WEBHOOK_SECRET/,
      );
    });

    it('rejects the fake provider in production, explicit or by default', () => {
      expect(() => testEnv({ NODE_ENV: 'production', LIVE_STREAM_PROVIDER: 'fake' })).toThrow(
        /LIVE_STREAM_PROVIDER/,
      );
      expect(() => testEnv({ NODE_ENV: 'production' })).toThrow(/LIVE_STREAM_PROVIDER/);
      // Production also requires non-localhost storage URLs and OAuth callback origins, the /v1
      // proxy secret and the SSR client key.
      const production = {
        NODE_ENV: 'production',
        S3_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
        MEDIA_PUBLIC_BASE_URL: 'https://media.example.com',
        OAUTH_CALLBACK_ORIGIN_WEB: 'https://shop.example.com',
        OAUTH_CALLBACK_ORIGIN_ADMIN: 'https://admin.example.com',
        API_PROXY_SECRET: 'test-api-proxy-secret-0123456789abcdef',
        SSR_CLIENT_KEY: 'test-ssr-client-key-0123456789abcdef',
        MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      };
      expect(() => testEnv({ ...production, ...cloudflare })).not.toThrow();
      // …where admin 2FA is on by default.
      expect(testEnv({ ...production, ...cloudflare }).ADMIN_MFA_REQUIRED).toBe(true);
    });

    it('rejects an unknown provider', () => {
      expect(() => testEnv({ LIVE_STREAM_PROVIDER: 'mux' })).toThrow(/LIVE_STREAM_PROVIDER/);
    });
  });

  describe('admin 2FA (G9)', () => {
    it('ADMIN_MFA_REQUIRED defaults off outside production and can be forced either way', () => {
      expect(testEnv().ADMIN_MFA_REQUIRED).toBe(false);
      expect(testEnv({ ADMIN_MFA_REQUIRED: 'true' }).ADMIN_MFA_REQUIRED).toBe(true);
      expect(() => testEnv({ ADMIN_MFA_REQUIRED: 'yes' })).toThrow(/ADMIN_MFA_REQUIRED/);
    });

    it('MFA_ENCRYPTION_KEY must be 32 bytes and is required in production', () => {
      expect(testEnv().MFA_ENCRYPTION_KEY).toBeUndefined();
      expect(() => testEnv({ MFA_ENCRYPTION_KEY: Buffer.alloc(16).toString('base64') })).toThrow(
        /MFA_ENCRYPTION_KEY/,
      );
      expect(() => testEnv({ NODE_ENV: 'production' })).toThrow(
        /MFA_ENCRYPTION_KEY is required in production/,
      );
    });
  });
});
