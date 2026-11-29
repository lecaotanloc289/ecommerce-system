import { redactRequestUrl, redactUrlSecrets } from '../../src/common/log-redaction';

describe('redactUrlSecrets', () => {
  it('redacts the token query value and keeps the rest', () => {
    expect(
      redactUrlSecrets('/v1/crm/unsubscribe/one-click?token=abcDEF123_-xyz&scope=MARKETING'),
    ).toBe('/v1/crm/unsubscribe/one-click?token=%5Bredacted%5D&scope=MARKETING');
  });

  it('redacts the OAuth callback code and state, keeping other params', () => {
    const url = redactUrlSecrets(
      '/v1/auth/google/callback?state=web.abcdef&code=4/0Axyz&scope=email+profile',
    );
    expect(url).not.toContain('web.abcdef');
    expect(url).not.toContain('4/0Axyz');
    expect(url).not.toContain('4%2F0Axyz');
    const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    expect(params.get('code')).toBe('[redacted]');
    expect(params.get('state')).toBe('[redacted]');
    expect(params.get('scope')).toBe('email profile');
  });

  it('leaves URLs without secrets untouched', () => {
    expect(redactUrlSecrets('/v1/products?cursor=01ABC&limit=20')).toBe(
      '/v1/products?cursor=01ABC&limit=20',
    );
    expect(redactUrlSecrets('/v1/health')).toBe('/v1/health');
  });

  it('redactRequestUrl rewrites the serialized request url in place', () => {
    const req = { method: 'POST', url: '/v1/crm/unsubscribe/one-click?token=secret&scope=ALL' };
    expect(redactRequestUrl(req).url).not.toContain('secret');
  });

  it('redactRequestUrl redacts a copy of the parsed query, leaving the live object untouched', () => {
    const query = { state: 'web.abc', code: '4/0Axyz', scope: 'email' };
    const req = { url: '/v1/auth/google/callback?state=web.abc&code=4/0Axyz&scope=email', query };
    expect(redactRequestUrl(req).query).toEqual({
      state: '[redacted]',
      code: '[redacted]',
      scope: 'email',
    });
    expect(query).toEqual({ state: 'web.abc', code: '4/0Axyz', scope: 'email' });
    const plain = { cursor: '01ABC' };
    expect(redactRequestUrl({ url: '/v1/products?cursor=01ABC', query: plain }).query).toBe(plain);
  });
});
