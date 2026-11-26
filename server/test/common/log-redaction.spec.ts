import { redactUrlSecrets, serializeRequest } from '../../src/common/log-redaction';

describe('redactUrlSecrets', () => {
  it('redacts the token query value and keeps the rest', () => {
    expect(
      redactUrlSecrets('/v1/crm/unsubscribe/one-click?token=abcDEF123_-xyz&scope=MARKETING'),
    ).toBe('/v1/crm/unsubscribe/one-click?token=%5Bredacted%5D&scope=MARKETING');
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
});
