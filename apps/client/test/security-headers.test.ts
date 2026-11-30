import type { NextConfig } from 'next';
import { unstable_getResponseFromNextConfig } from 'next/experimental/testing/server';
import { describe, expect, it, vi } from 'vitest';
import nextConfig from '../next.config';

// next.config.ts wraps the config with next-intl's plugin and starts the OpenNext dev bindings
// on import; neither matters for `headers()` (vi.mock is hoisted above the import).
vi.mock('next-intl/plugin', () => ({ default: () => (config: NextConfig) => config }));
vi.mock('@opennextjs/cloudflare', () => ({
  initOpenNextCloudflareForDev: () => Promise.resolve(),
}));

/** The response headers Next derives from next.config `headers()` for `path`. */
async function headersFor(path: string): Promise<Headers> {
  const response = await unstable_getResponseFromNextConfig({
    url: `https://shop.example.com${path}`,
    nextConfig,
  });
  return response.headers;
}

describe('next.config security headers', () => {
  it.each(['/', '/vi', '/en/checkout/review', '/vi/account/orders/01J9ZQ4V6N5X8Y7W3T2R1P0M9K'])(
    'forbids framing and MIME sniffing on %s',
    async (path) => {
      const headers = await headersFor(path);
      expect(headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
      expect(headers.get('x-frame-options')).toBe('DENY');
      expect(headers.get('x-content-type-options')).toBe('nosniff');
      expect(headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
      expect(headers.get('strict-transport-security')).toBe('max-age=31536000');
    },
  );

  it('keeps no-referrer on the unsubscribe page (its URL carries a token) with the global headers', async () => {
    for (const locale of ['vi', 'en']) {
      const headers = await headersFor(`/${locale}/unsubscribe?token=abc&scope=ALL`);
      expect(headers.get('referrer-policy')).toBe('no-referrer');
      expect(headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
      expect(headers.get('x-frame-options')).toBe('DENY');
    }
  });
});
