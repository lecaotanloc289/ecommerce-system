import { describe, expect, it, vi } from 'vitest';
import type { FetchLike, RefundLookupInput } from '../src';
import {
  createVnpayProvider,
  hmacSha512,
  QUERY_RESPONSE_HASH_FIELDS,
  type VnpayConfig,
} from '../src/vnpay';
import { asyncCodeOf, jsonResponse } from './helpers';

const SECRET = 'SECRETKEYFORTESTS0123456789ABCDE';
const PAYMENT_ID = '01JD0000000000000000000000';
const LOOKUP_AT = new Date('2026-11-25T01:00:00Z'); // 08:00:00 GMT+7

function provider(overrides: Partial<VnpayConfig> = {}) {
  return createVnpayProvider({
    tmnCode: 'DEMOV210',
    hashSecret: SECRET,
    payUrl: 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
    apiUrl: 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
    now: () => LOOKUP_AT,
    serverIpAddr: '10.0.0.5',
    requestId: () => 'QUERY000000000000000000000000001',
    ...overrides,
  });
}

const bodyText = (init: RequestInit | undefined): string =>
  typeof init?.body === 'string' ? init.body : '';

describe('VNPay lookupRefund (querydr)', () => {
  const lookupInput: RefundLookupInput = {
    refundId: '01JD0000000000000000000099',
    providerRefundId: null,
    paymentId: PAYMENT_ID,
    providerTxnId: '14226112',
    providerRef: '20261123103111',
    amount: { amount: 50_000, currency: 'VND' },
  };
  /** A partial refund of 50 000đ that VNPay completed. */
  const okResponse = {
    vnp_ResponseId: 'RESP2',
    vnp_Command: 'querydr',
    vnp_ResponseCode: '00',
    vnp_Message: 'Success',
    vnp_TmnCode: 'DEMOV210',
    vnp_TxnRef: PAYMENT_ID,
    vnp_Amount: '5000000',
    vnp_BankCode: 'NCB',
    vnp_PayDate: '20261125080100',
    vnp_TransactionNo: '14226999',
    vnp_TransactionType: '03',
    vnp_TransactionStatus: '00',
    vnp_OrderInfo: 'Khach doi y',
    // printf '%s' 'RESP2|querydr|00|Success|DEMOV210|01JD…00|5000000|NCB|20261125080100|14226999|03|00|Khach doi y||' | openssl dgst -sha512 -hmac "$SECRET"
    // (QUERY_RESPONSE_HASH_FIELDS order; both promotion fields empty)
    vnp_SecureHash:
      '3eedc6652fe394ad76e94e1db912e728c3a396f2a5137c0cbe4fec1b57667deb' +
      '7b19757a42188e40a3676555d8a21d061a9221b94399a437ab2cb6adad38fbcc',
  };

  /** `okResponse` with fields overridden and re-signed (pinned field order, proven by the first test). */
  function signedResponse(overrides: Record<string, string>): Record<string, string> {
    const body: Record<string, string> = { ...okResponse, ...overrides };
    const data = QUERY_RESPONSE_HASH_FIELDS.map((field) => body[field] ?? '').join('|');
    return { ...body, vnp_SecureHash: hmacSha512(SECRET, data) };
  }

  const answering = (body: unknown, input: RefundLookupInput = lookupInput) =>
    provider({ fetch: () => Promise.resolve(jsonResponse(body)) }).lookupRefund(input);

  it('POSTs querydr with the pipe-ordered checksum and maps a completed refund to SUCCEEDED', async () => {
    const fetchMock = vi.fn<FetchLike>(() => Promise.resolve(jsonResponse(okResponse)));
    const result = await provider({ fetch: fetchMock }).lookupRefund(lookupInput);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://sandbox.vnpayment.vn/merchant_webapi/api/transaction');
    expect(init?.method).toBe('POST');
    const sent: unknown = JSON.parse(bodyText(init));
    expect(sent).toEqual({
      vnp_RequestId: 'QUERY000000000000000000000000001',
      vnp_Version: '2.1.0',
      vnp_Command: 'querydr',
      vnp_TmnCode: 'DEMOV210',
      vnp_TxnRef: PAYMENT_ID,
      vnp_OrderInfo: `Truy van hoan tien ${PAYMENT_ID}`,
      vnp_TransactionDate: '20261123103111',
      vnp_CreateDate: '20261125080000',
      vnp_IpAddr: '10.0.0.5',
      // printf '%s' 'QUERY…001|2.1.0|querydr|DEMOV210|01JD…00|20261123103111|20261125080000|10.0.0.5|Truy van hoan tien 01JD…00' | openssl dgst -sha512 -hmac "$SECRET"
      vnp_SecureHash:
        'f257773e2816f8ac73e81c0c92516c3647fe3c5a047c2bc3ad54878010312138' +
        '10f9b4993edca04722bf3e11c1ea22c7923e72a0228e2aca8f68ced679198775',
    });
    expect(result).toMatchObject({
      status: 'SUCCEEDED',
      providerRefundId: '14226999',
      failureCode: null,
      exact: false,
    });
  });

  it('uses a fresh 32-character request id per call by default', async () => {
    const fetchMock = vi.fn<FetchLike>(() => Promise.resolve(jsonResponse(okResponse)));
    const p = createVnpayProvider({
      tmnCode: 'DEMOV210',
      hashSecret: SECRET,
      payUrl: 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
      apiUrl: 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
      fetch: fetchMock,
    });
    await p.lookupRefund(lookupInput);
    await p.lookupRefund(lookupInput);
    const ids = fetchMock.mock.calls.map(([, init]) => {
      const sent: unknown = JSON.parse(bodyText(init));
      return typeof sent === 'object' && sent !== null && 'vnp_RequestId' in sent
        ? String(sent.vnp_RequestId)
        : '';
    });
    expect(ids[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(ids[1]).toMatch(/^[0-9a-f]{32}$/);
    expect(ids[1]).not.toBe(ids[0]);
  });

  it('maps the refund transaction status: still processing → PENDING, rejected / error → FAILED', async () => {
    for (const status of ['05', '06', '01', '77']) {
      expect(await answering(signedResponse({ vnp_TransactionStatus: status }))).toMatchObject({
        status: 'PENDING',
        failureCode: status,
      });
    }
    for (const status of ['09', '02']) {
      expect(await answering(signedResponse({ vnp_TransactionStatus: status }))).toMatchObject({
        status: 'FAILED',
        failureCode: status,
        providerRefundId: '14226999',
      });
    }
  });

  it('recognises a full refund (type 02) of the whole payment', async () => {
    const full = signedResponse({ vnp_TransactionType: '02', vnp_Amount: '15000000' });
    const result = await answering(full, {
      ...lookupInput,
      amount: { amount: 150_000, currency: 'VND' },
    });
    expect(result.status).toBe('SUCCEEDED');
  });

  it('answers NOT_FOUND for the payment itself, a refund of another amount, and code 91', async () => {
    const payment = signedResponse({ vnp_TransactionType: '01', vnp_Amount: '15000000' });
    expect(await answering(payment)).toMatchObject({ status: 'NOT_FOUND', providerRefundId: null });
    // A sibling sub-order's refund must never settle this one.
    expect((await answering(signedResponse({ vnp_Amount: '7000000' }))).status).toBe('NOT_FOUND');
    expect(await answering({ vnp_ResponseCode: '91', vnp_Message: 'not found' })).toMatchObject({
      status: 'NOT_FOUND',
      failureCode: '91',
    });
  });

  it('refuses a forged checksum and a signed answer about another payment', async () => {
    const forged = { ...okResponse, vnp_TransactionStatus: '09' };
    expect(await asyncCodeOf(answering(forged))).toBe('payment.error.signature-invalid');
    const other = signedResponse({ vnp_TxnRef: '01JD0000000000000000000001' });
    expect(await asyncCodeOf(answering(other))).toBe('payment.error.signature-invalid');
  });

  it('throws validation-failed when VNPay refuses the lookup itself', async () => {
    for (const code of ['02', '03', '97']) {
      expect(await asyncCodeOf(answering({ vnp_ResponseCode: code }))).toBe(
        'common.error.validation-failed',
      );
    }
  });

  it('throws provider-unavailable on a duplicate request id, code 99, HTTP / network errors and garbage', async () => {
    const transient: FetchLike[] = [
      () => Promise.resolve(jsonResponse({ vnp_ResponseCode: '94' })),
      () => Promise.resolve(jsonResponse({ vnp_ResponseCode: '99' })),
      () => Promise.resolve(jsonResponse({ error: 'down' }, 503)),
      () => Promise.reject(new TypeError('fetch failed')),
      () => Promise.resolve(new Response('<html>', { status: 200 })),
    ];
    for (const fetchImpl of transient) {
      expect(await asyncCodeOf(provider({ fetch: fetchImpl }).lookupRefund(lookupInput))).toBe(
        'payment.error.provider-unavailable',
      );
    }
  });

  it('validates the lookup before calling VNPay', async () => {
    const fetchMock = vi.fn<FetchLike>(() => Promise.resolve(jsonResponse(okResponse)));
    const p = provider({ fetch: fetchMock });
    expect(await asyncCodeOf(p.lookupRefund({ ...lookupInput, providerRef: null }))).toBe(
      'common.error.validation-failed',
    );
    expect(
      await asyncCodeOf(p.lookupRefund({ ...lookupInput, amount: { amount: 5, currency: 'USD' } })),
    ).toBe('money.error.currency-mismatch');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
