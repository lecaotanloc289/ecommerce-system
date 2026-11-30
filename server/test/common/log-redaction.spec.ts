import { redactUrlSecrets, serializeRequest } from '../../src/common/log-redaction';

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
});

describe('serializeRequest', () => {
  it('redacts the url, drops query / params and keeps only allow-listed headers', () => {
    const logged = serializeRequest({
      id: 7,
      method: 'POST',
      url: '/v1/crm/unsubscribe/one-click?token=secret&scope=ALL',
      query: { token: 'secret', scope: 'ALL' },
      params: { id: 'x' },
      headers: { 'user-agent': 'ua', 'cf-webhook-auth': 'secret', authorization: 'Bearer secret' },
      remoteAddress: '10.0.0.1',
      remotePort: 1234,
    });
    expect(logged).toEqual({
      id: 7,
      method: 'POST',
      url: '/v1/crm/unsubscribe/one-click?token=%5Bredacted%5D&scope=ALL',
      headers: { 'user-agent': 'ua' },
      remoteAddress: '10.0.0.1',
      remotePort: 1234,
    });
  });

  it('redacts the OAuth callback code and state and never logs the parsed query', () => {
    const query = { state: 'web.abc', code: '4/0Axyz', scope: 'email' };
    const req = { url: '/v1/auth/google/callback?state=web.abc&code=4/0Axyz&scope=email', query };
    const logged = serializeRequest(req);
    expect(logged.url).toBe(
      '/v1/auth/google/callback?state=%5Bredacted%5D&code=%5Bredacted%5D&scope=email',
    );
    expect(logged).not.toHaveProperty('query');
    // the live request object the handler reads is untouched
    expect(query).toEqual({ state: 'web.abc', code: '4/0Axyz', scope: 'email' });
    expect(req.url).toBe('/v1/auth/google/callback?state=web.abc&code=4/0Axyz&scope=email');
  });
});
