import Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';
import type { RefundLookupInput } from '../src';
import { createStripeProvider } from '../src/stripe';
import { asyncCodeOf, codeOf, jsonResponse } from './helpers';

const WEBHOOK_SECRET = 'whsec_test_secret';
const PAYMENT_ID = '01JD0000000000000000000000';
const REFUND_ID = '01JD0000000000000000000099';

type FetchFn = typeof fetch;

/** A real Stripe client whose HTTP goes to `fetchImpl` — nothing reaches the network. */
function setup(fetchImpl: FetchFn) {
  const fetchMock = vi.fn<FetchFn>(fetchImpl);
  const client = new Stripe('sk_test_123', {
    httpClient: Stripe.createFetchHttpClient(fetchMock),
    maxNetworkRetries: 0,
  });
  const provider = createStripeProvider({
    secretKey: 'sk_test_123',
    webhookSecret: WEBHOOK_SECRET,
    client,
  });
  return { provider, client, fetchMock };
}

const notCalled: FetchFn = () => Promise.reject(new Error('unexpected HTTP call'));

/** Path + query of the n-th request the Stripe client sent. */
function target(fetchMock: ReturnType<typeof vi.fn<FetchFn>>, n = 0): URL {
  const input = fetchMock.mock.calls[n]?.[0];
  return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : '');
}

function refundObject(overrides: Record<string, unknown> = {}) {
  return {
    id: 're_test_1',
    object: 'refund',
    amount: 50_000,
    currency: 'vnd',
    status: 'succeeded',
    payment_intent: 'pi_test_1',
    metadata: { refundId: REFUND_ID, paymentId: PAYMENT_ID },
    ...overrides,
  };
}

const refundList = (data: unknown[]) => ({
  object: 'list',
  url: '/v1/refunds',
  has_more: false,
  data,
});

const stripeError = (status: number, type: string, code?: string) =>
  jsonResponse({ error: { type, message: 'x', ...(code ? { code } : {}) } }, status);

describe('Stripe lookupRefund', () => {
  const lookupInput: RefundLookupInput = {
    refundId: REFUND_ID,
    providerRefundId: 're_test_1',
    paymentId: PAYMENT_ID,
    providerTxnId: 'pi_test_1',
    providerRef: 'cs_test_1',
    amount: { amount: 50_000, currency: 'VND' },
  };

  it('retrieves the refund by its id and maps succeeded → SUCCEEDED', async () => {
    const { provider, fetchMock } = setup(() => Promise.resolve(jsonResponse(refundObject())));
    expect(await provider.lookupRefund(lookupInput)).toMatchObject({
      status: 'SUCCEEDED',
      providerRefundId: 're_test_1',
      failureCode: null,
      exact: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(target(fetchMock).pathname).toBe('/v1/refunds/re_test_1');
  });

  it('maps pending / requires_action → PENDING and failed / canceled → FAILED with the reason', async () => {
    for (const status of ['pending', 'requires_action']) {
      const { provider } = setup(() => Promise.resolve(jsonResponse(refundObject({ status }))));
      expect(await provider.lookupRefund(lookupInput)).toMatchObject({
        status: 'PENDING',
        failureCode: status,
      });
    }
    const failed = setup(() =>
      Promise.resolve(
        jsonResponse(refundObject({ status: 'failed', failure_reason: 'lost_or_stolen_card' })),
      ),
    );
    expect(await failed.provider.lookupRefund(lookupInput)).toMatchObject({
      status: 'FAILED',
      failureCode: 'lost_or_stolen_card',
      providerRefundId: 're_test_1',
    });
    const canceled = setup(() =>
      Promise.resolve(jsonResponse(refundObject({ status: 'canceled' }))),
    );
    expect((await canceled.provider.lookupRefund(lookupInput)).status).toBe('FAILED');
  });

  it('without a refund id, finds the refund among the PaymentIntent refunds by metadata.refundId', async () => {
    const { provider, fetchMock } = setup(() =>
      Promise.resolve(
        jsonResponse(
          refundList([
            refundObject({ id: 're_other', metadata: { refundId: '01JD00000000000000000000ZZ' } }),
            refundObject({ id: 're_dashboard', metadata: {} }),
            refundObject({ id: 're_ours', status: 'pending' }),
          ]),
        ),
      ),
    );
    expect(await provider.lookupRefund({ ...lookupInput, providerRefundId: null })).toMatchObject({
      status: 'PENDING',
      providerRefundId: 're_ours',
      exact: true,
    });
    const url = target(fetchMock);
    expect(url.pathname).toBe('/v1/refunds');
    expect(url.searchParams.get('payment_intent')).toBe('pi_test_1');
  });

  it('answers NOT_FOUND when Stripe has no refund with our id', async () => {
    const empty = setup(() =>
      Promise.resolve(
        jsonResponse(refundList([refundObject({ metadata: { refundId: 'other' } })])),
      ),
    );
    expect(
      await empty.provider.lookupRefund({ ...lookupInput, providerRefundId: null }),
    ).toMatchObject({ status: 'NOT_FOUND', providerRefundId: null, exact: true });

    const missing = setup(() =>
      Promise.resolve(stripeError(404, 'invalid_request_error', 'resource_missing')),
    );
    expect((await missing.provider.lookupRefund(lookupInput)).status).toBe('NOT_FOUND');

    // The stored id points at a refund created for another of our Refund rows.
    const foreign = setup(() =>
      Promise.resolve(jsonResponse(refundObject({ metadata: { refundId: 'other' } }))),
    );
    expect((await foreign.provider.lookupRefund(lookupInput)).status).toBe('NOT_FOUND');
  });

  it('maps a refused lookup (400) to validation-failed and 401/429/5xx/network to provider-unavailable', async () => {
    const refused = setup(() => Promise.resolve(stripeError(400, 'invalid_request_error')));
    expect(await asyncCodeOf(refused.provider.lookupRefund(lookupInput))).toBe(
      'common.error.validation-failed',
    );
    const transient: FetchFn[] = [
      () => Promise.resolve(stripeError(502, 'api_error')),
      () => Promise.resolve(stripeError(401, 'authentication_error')),
      () => Promise.resolve(stripeError(429, 'rate_limit_error')),
      () => Promise.reject(new TypeError('fetch failed')),
    ];
    for (const fetchImpl of transient) {
      const { provider } = setup(fetchImpl);
      expect(await asyncCodeOf(provider.lookupRefund(lookupInput))).toBe(
        'payment.error.provider-unavailable',
      );
    }
  });
});

describe('Stripe verifyWebhook — refund events', () => {
  const { provider, client } = setup(notCalled);

  function signed(type: string, object: Record<string, unknown>, secret = WEBHOOK_SECRET) {
    const payload = JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object } });
    const header = client.webhooks.generateTestHeaderString({ payload, secret });
    return { headers: { 'stripe-signature': header }, rawBody: payload, query: {} };
  }

  it('maps refund.updated / charge.refund.updated / refund.failed to a REFUND result', () => {
    for (const type of ['refund.updated', 'charge.refund.updated']) {
      expect(provider.verifyWebhook(signed(type, refundObject()))).toMatchObject({
        status: 'REFUND',
        refundId: REFUND_ID,
        providerRefundId: 're_test_1',
        providerTxnId: 'pi_test_1',
        outcome: 'SUCCEEDED',
        failureCode: null,
        amount: { amount: 50_000, currency: 'VND' },
      });
    }
    expect(
      provider.verifyWebhook(
        signed(
          'refund.failed',
          refundObject({ status: 'failed', failure_reason: 'expired_or_canceled_card' }),
        ),
      ),
    ).toMatchObject({
      status: 'REFUND',
      outcome: 'FAILED',
      failureCode: 'expired_or_canceled_card',
    });
    expect(
      provider.verifyWebhook(signed('refund.updated', refundObject({ status: 'pending' }))),
    ).toMatchObject({ status: 'REFUND', outcome: 'PENDING', failureCode: 'pending' });
  });

  it('reads the PaymentIntent id from an expanded object and tolerates a missing one', () => {
    const expanded = signed(
      'refund.updated',
      refundObject({ payment_intent: { id: 'pi_test_9', object: 'payment_intent' } }),
    );
    expect(provider.verifyWebhook(expanded)).toMatchObject({ providerTxnId: 'pi_test_9' });
    const none = signed('refund.updated', refundObject({ payment_intent: null }));
    expect(provider.verifyWebhook(none)).toMatchObject({ status: 'REFUND', providerTxnId: null });
  });

  it('ignores refunds that do not carry our refund id, and refund.created', () => {
    for (const metadata of [{}, null, { refundId: '' }]) {
      expect(
        provider.verifyWebhook(signed('refund.updated', refundObject({ metadata }))),
      ).toMatchObject({ status: 'IGNORED', eventType: 'refund.updated' });
    }
    expect(provider.verifyWebhook(signed('refund.created', refundObject()))).toMatchObject({
      status: 'IGNORED',
    });
  });

  it('rejects a refund event signed with another secret, and an unknown currency', () => {
    expect(
      codeOf(() => provider.verifyWebhook(signed('refund.updated', refundObject(), 'whsec_other'))),
    ).toBe('payment.error.signature-invalid');
    expect(
      codeOf(() =>
        provider.verifyWebhook(signed('refund.updated', refundObject({ currency: 'xyz' }))),
      ),
    ).toBe('payment.error.amount-mismatch');
  });
});
