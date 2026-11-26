import { CurrencySchema, DomainError, type Currency, type Money } from '@repo/core';
import Stripe from 'stripe';
import { assertCurrency, assertPositiveAmount, single } from '../internal';
import type {
  CreateSessionInput,
  CreateSessionResult,
  PaymentProvider,
  RefundInput,
  RefundLookupInput,
  RefundLookupResult,
  RefundResult,
  WebhookRequest,
  WebhookResult,
} from '../types';

export interface StripeConfig {
  /** Secret API key (`sk_...`). Env: `STRIPE_SECRET_KEY`. Unused when `client` is given. */
  secretKey: string;
  /** Webhook endpoint signing secret (`whsec_...`). Env: `STRIPE_WEBHOOK_SECRET`. */
  webhookSecret: string;
  /**
   * Injected Stripe client. Tests pass `new Stripe(key, { httpClient: Stripe.createFetchHttpClient(fakeFetch) })`
   * so nothing hits the network. Default: `new Stripe(secretKey, { maxNetworkRetries: 2 })`.
   */
  client?: Stripe;
  /**
   * Currencies to accept. Default `['USD', 'VND']`. Our Money is already in Stripe's unit for both:
   * USD in cents, VND in đồng (Stripe treats VND as zero-decimal) — amounts pass through unchanged.
   */
  currencies?: readonly Currency[];
  /** Checkout Session lifetime. Stripe allows 30..1440 minutes. Default 30. */
  sessionTtlMinutes?: number;
  /** Max age of a webhook signature timestamp. Default 300 s (Stripe's default). */
  webhookToleranceSeconds?: number;
  /** Injected clock. Default: `() => new Date()`. */
  now?: () => Date;
}

const DEFAULT_CURRENCIES: readonly Currency[] = ['USD', 'VND'];
const DEFAULT_TTL_MINUTES = 30;
const DEFAULT_TOLERANCE_SECONDS = 300;

function invalidSignature(reason: string): DomainError {
  return new DomainError('payment.error.signature-invalid', { provider: 'STRIPE', reason });
}

function unavailable(error: unknown): DomainError {
  if (error instanceof Stripe.errors.StripeError) {
    return new DomainError('payment.error.provider-unavailable', {
      provider: 'STRIPE',
      reason: error.type,
      status: error.statusCode ?? 0,
    });
  }
  return new DomainError('payment.error.provider-unavailable', {
    provider: 'STRIPE',
    reason: 'unknown',
  });
}

/**
 * Stripe refused the request itself (400 invalid request, 402 card/payment error, 404 unknown
 * object): retrying the same request cannot succeed. 401/403 (key/config), 409 (conflict),
 * 429, 5xx, network and idempotency errors are treated as transient.
 */
function isFinalRejection(error: unknown): error is InstanceType<typeof Stripe.errors.StripeError> {
  return (
    error instanceof Stripe.errors.StripeError &&
    !(error instanceof Stripe.errors.StripeIdempotencyError) &&
    (error.statusCode === 400 || error.statusCode === 402 || error.statusCode === 404)
  );
}

/** Stripe amount + lower-case currency → Money; anything unexpected is an amount mismatch. */
function toMoney(amount: number | null, currency: string | null): Money {
  const parsed = CurrencySchema.safeParse(currency?.toUpperCase());
  if (amount === null || !Number.isSafeInteger(amount) || !parsed.success) {
    throw new DomainError('payment.error.amount-mismatch', {
      provider: 'STRIPE',
      received: `${String(amount)} ${String(currency)}`,
    });
  }
  return { amount, currency: parsed.data };
}

function sessionPaymentId(session: Stripe.Checkout.Session): string | undefined {
  return session.client_reference_id ?? session.metadata?.paymentId ?? undefined;
}

function sessionTxnId(session: Stripe.Checkout.Session): string {
  const pi = session.payment_intent;
  if (typeof pi === 'string') return pi;
  return pi?.id ?? session.id;
}

const REFUND_STATUS: Record<string, RefundResult['status']> = {
  succeeded: 'SUCCEEDED',
  pending: 'PENDING',
  requires_action: 'PENDING',
  failed: 'FAILED',
  canceled: 'FAILED',
};

/** A Stripe refund's state in our terms (unknown / missing status: still in flight). */
function refundState(refund: Stripe.Refund): Pick<RefundResult, 'status' | 'failureCode'> {
  const status = REFUND_STATUS[refund.status ?? ''] ?? 'PENDING';
  return {
    status,
    failureCode: status === 'SUCCEEDED' ? null : (refund.failure_reason ?? refund.status),
  };
}

/** Stripe answered 404: the object does not exist (for this account / mode). */
function isMissing(error: unknown): boolean {
  return error instanceof Stripe.errors.StripeError && error.statusCode === 404;
}

export type StripeProvider = PaymentProvider & { readonly id: 'STRIPE' };

export function createStripeProvider(config: StripeConfig): StripeProvider {
  const stripe = config.client ?? new Stripe(config.secretKey, { maxNetworkRetries: 2 });
  const currencies = config.currencies ?? DEFAULT_CURRENCIES;
  const ttlMinutes = config.sessionTtlMinutes ?? DEFAULT_TTL_MINUTES;
  const tolerance = config.webhookToleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  const now = config.now ?? (() => new Date());

  async function createSession(input: CreateSessionInput): Promise<CreateSessionResult> {
    assertCurrency('STRIPE', currencies, input.amount);
    assertPositiveAmount(input.amount);
    const expiresAt = Math.floor(now().getTime() / 1000) + ttlMinutes * 60;
    const metadata = { paymentId: input.paymentId, orderId: input.orderId };

    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.create(
        {
          mode: 'payment',
          client_reference_id: input.paymentId,
          metadata,
          // Copied onto the PaymentIntent so it can be traced back from the Stripe dashboard.
          payment_intent_data: { metadata },
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: input.amount.currency.toLowerCase(),
                unit_amount: input.amount.amount,
                product_data: { name: input.description.trim() || `Order ${input.orderId}` },
              },
            },
          ],
          success_url: input.returnUrl,
          cancel_url: input.returnUrl,
          locale: input.locale === 'VI' ? 'vi' : 'en',
          expires_at: expiresAt,
        },
        // No explicit idempotency key: `expires_at` changes on every worker retry, and Stripe
        // rejects a reused key with different params. stripe-node still adds its own key to its
        // internal network retries. A session orphaned by a lost response is harmless: nobody
        // has its URL, and it expires.
      );
    } catch (error) {
      if (isFinalRejection(error)) {
        // Stripe will never accept this request (e.g. amount below its minimum): don't retry.
        throw new DomainError('common.error.validation-failed', {
          provider: 'STRIPE',
          reason: error.type,
          code: error.code ?? '',
        });
      }
      throw unavailable(error);
    }
    if (!session.url) {
      throw new DomainError('payment.error.provider-unavailable', {
        provider: 'STRIPE',
        reason: 'missing-session-url',
      });
    }
    return {
      redirectUrl: session.url,
      providerRef: session.id,
      expiresAt: new Date(session.expires_at * 1000),
    };
  }

  function verifyWebhook(req: WebhookRequest): WebhookResult {
    const header = single(req.headers['stripe-signature']);
    if (header === undefined || header === '') throw invalidSignature('missing-header');

    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(req.rawBody, header, config.webhookSecret, tolerance);
    } catch (error) {
      // Signature mismatch, stale timestamp (tolerance) or unparseable body. Never log the payload.
      throw invalidSignature(error instanceof Stripe.errors.StripeError ? error.type : 'invalid');
    }
    const ignored: WebhookResult = { status: 'IGNORED', eventType: event.type, raw: event };

    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object;
        const paymentId = sessionPaymentId(session);
        // `unpaid` = delayed payment method still settling; its async_payment_* event follows.
        if (paymentId === undefined || session.payment_status !== 'paid') return ignored;
        return {
          status: 'CONFIRMED',
          paymentId,
          providerTxnId: sessionTxnId(session),
          amount: toMoney(session.amount_total, session.currency),
          raw: event,
        };
      }
      case 'checkout.session.expired':
      case 'checkout.session.async_payment_failed': {
        const session = event.data.object;
        const paymentId = sessionPaymentId(session);
        if (paymentId === undefined) return ignored;
        return {
          status: 'FAILED',
          paymentId,
          providerTxnId: sessionTxnId(session),
          amount: toMoney(session.amount_total, session.currency),
          raw: event,
        };
      }
      case 'refund.updated':
      case 'refund.failed':
      case 'charge.refund.updated': {
        const refund = event.data.object;
        const refundId = refund.metadata?.refundId;
        // Only refunds this adapter created carry our id (not ones made in the Stripe dashboard).
        if (refundId === undefined || refundId === '') return ignored;
        const intent = refund.payment_intent;
        const state = refundState(refund);
        return {
          status: 'REFUND',
          refundId,
          providerRefundId: refund.id,
          providerTxnId: typeof intent === 'string' ? intent : (intent?.id ?? null),
          outcome: state.status,
          failureCode: state.failureCode,
          amount: toMoney(refund.amount, refund.currency),
          raw: event,
        };
      }
      default:
        // Includes `payment_intent.payment_failed`: a declined card is NOT terminal for a Checkout
        // Session — the customer can retry in the same session until it expires — so the
        // terminal failure signal is `checkout.session.expired` / `async_payment_failed`.
        return ignored;
    }
  }

  async function refund(input: RefundInput): Promise<RefundResult> {
    assertCurrency('STRIPE', currencies, input.amount);
    assertPositiveAmount(input.amount);
    if (
      input.paymentAmount.currency !== input.amount.currency ||
      input.amount.amount > input.paymentAmount.amount
    ) {
      throw new DomainError('payment.error.amount-mismatch', {
        provider: 'STRIPE',
        refund: input.amount.amount,
        paid: input.paymentAmount.amount,
      });
    }

    let refund: Stripe.Refund;
    try {
      refund = await stripe.refunds.create(
        {
          payment_intent: input.providerTxnId,
          amount: input.amount.amount,
          metadata: {
            refundId: input.refundId,
            paymentId: input.paymentId,
            initiatedBy: input.initiatedBy,
            reason: input.reason.slice(0, 500),
          },
        },
        { idempotencyKey: `refund:${input.refundId}` },
      );
    } catch (error) {
      // Stripe refused this refund (already refunded, unknown intent, ...): final.
      if (isFinalRejection(error)) {
        return {
          providerRefundId: null,
          status: 'FAILED',
          failureCode: error.code ?? error.type,
          raw: { type: error.type, code: error.code ?? null, statusCode: error.statusCode ?? null },
        };
      }
      throw unavailable(error);
    }
    return { providerRefundId: refund.id, ...refundState(refund), raw: refund };
  }

  /**
   * `refunds.retrieve` when we hold the refund id; otherwise the PaymentIntent's refunds are
   * searched for the `metadata.refundId` that `refund` set (its answer may have been lost).
   * Either way the match is this very refund (`exact: true`).
   */
  async function lookupRefund(input: RefundLookupInput): Promise<RefundLookupResult> {
    const notFound: RefundLookupResult = {
      status: 'NOT_FOUND',
      providerRefundId: null,
      failureCode: null,
      exact: true,
      raw: null,
    };
    let found: Stripe.Refund | undefined;
    try {
      if (input.providerRefundId !== null) {
        found = await stripe.refunds.retrieve(input.providerRefundId);
      } else {
        const refunds = stripe.refunds.list({ payment_intent: input.providerTxnId, limit: 100 });
        for await (const candidate of refunds) {
          if (candidate.metadata?.refundId === input.refundId) {
            found = candidate;
            break;
          }
        }
      }
    } catch (error) {
      if (isMissing(error)) return notFound;
      if (isFinalRejection(error)) {
        throw new DomainError('common.error.validation-failed', {
          provider: 'STRIPE',
          reason: error.type,
          code: error.code ?? '',
        });
      }
      throw unavailable(error);
    }
    // A refund id that belongs to another of our refunds is not an answer about this one.
    const owner = found?.metadata?.refundId;
    if (!found || (owner !== undefined && owner !== input.refundId)) return notFound;
    return { providerRefundId: found.id, ...refundState(found), exact: true, raw: found };
  }

  return { id: 'STRIPE', currencies, createSession, verifyWebhook, refund, lookupRefund };
}
