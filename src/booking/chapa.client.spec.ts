import {
  chapaErrorDetail,
  chapaNames,
  chapaPhone,
  chapaReferenceFrom,
  ChapaVerification,
} from './chapa.client';
import { chapaResult, gatewayOf, paymentGateway } from './booking.service';

describe('Chapa request fields', () => {
  it('phone: Ethiopian numbers in the international form', () => {
    expect(chapaPhone('0911223344')).toBe('+251911223344');
    expect(chapaPhone('0711223344')).toBe('+251711223344');
    expect(chapaPhone('251911223344')).toBe('+251911223344');
    expect(chapaPhone(' +251911223344 ')).toBe('+251911223344');
  });

  it('names: first word, then the rest (or the first again)', () => {
    expect(chapaNames('Hana Tesfaye Bekele')).toEqual({
      first_name: 'Hana',
      last_name: 'Tesfaye Bekele',
    });
    expect(chapaNames('  Abebe ')).toEqual({
      first_name: 'Abebe',
      last_name: 'Abebe',
    });
  });

  it('reference: the last path segment of the checkout URL', () => {
    expect(
      chapaReferenceFrom('https://checkout.chapa.global/CH0Vn2VASWCi'),
    ).toBe('CH0Vn2VASWCi');
    expect(chapaReferenceFrom('https://checkout.chapa.global/')).toBeNull();
    expect(chapaReferenceFrom('javascript:alert(1)')).toBeNull();
    expect(chapaReferenceFrom('not a url')).toBeNull();
  });

  it("error detail: Chapa's code and message only", () => {
    expect(
      chapaErrorDetail({
        response: {
          data: {
            status: 'error',
            message: 'Access denied: Insufficient permissions',
            error: { code: 'FORBIDDEN' },
          },
        },
      }),
    ).toBe(' (FORBIDDEN: Access denied: Insufficient permissions)');
    expect(chapaErrorDetail({ response: { data: '<html>' } })).toBe('');
    expect(chapaErrorDetail(new Error('timeout'))).toBe('');
  });
});

describe('Chapa verify answers', () => {
  const expected = { bookingReference: 'BT-AAAA1111', amountCents: 245050 };
  const answer = (over: Partial<ChapaVerification>): ChapaVerification => ({
    status: 'SUCCESS',
    amount: 245050,
    serviceFee: null,
    currency: 'ETB',
    merchantReference: 'BT-AAAA1111',
    chapaReference: 'CH1',
    paymentMethod: 'telebirr',
    ...over,
  });

  it('paid only for this reference, in ETB, for exactly the amount', () => {
    expect(chapaResult(answer({}), expected)).toEqual({ kind: 'paid' });
    expect(chapaResult(answer({ merchantReference: null }), expected)).toEqual({
      kind: 'paid',
    });
    expect(chapaResult(answer({ amount: 245049 }), expected).kind).toBe(
      'review',
    );
    expect(chapaResult(answer({ amount: null }), expected).kind).toBe('review');
    expect(chapaResult(answer({ currency: 'USD' }), expected).kind).toBe(
      'review',
    );
    expect(
      chapaResult(answer({ merchantReference: 'BT-OTHER000' }), expected).kind,
    ).toBe('review');
  });

  it("paid when the amount includes Chapa's fee (test mode 2026-12-28)", () => {
    // 2450 ETB booked; Chapa answered amount 251125 with service_fee 6125.
    const booked = { bookingReference: 'BT-AAAA1111', amountCents: 245000 };
    expect(
      chapaResult(answer({ amount: 251125, serviceFee: 6125 }), booked),
    ).toEqual({ kind: 'paid' });
    expect(
      chapaResult(answer({ amount: 245000, serviceFee: 6125 }), booked),
    ).toEqual({ kind: 'paid' });
    expect(
      chapaResult(answer({ amount: 251125, serviceFee: 6000 }), booked).kind,
    ).toBe('review');
    expect(
      chapaResult(answer({ amount: 251125, serviceFee: null }), booked).kind,
    ).toBe('review');
  });

  it('failed, cancelled and blocked end the payment; anything else waits', () => {
    for (const status of ['FAILED', 'CANCELLED', 'BLOCKED']) {
      expect(chapaResult(answer({ status }), expected)).toEqual({
        kind: 'failed',
      });
    }
    for (const status of ['PENDING', 'INCOMPLETE', 'AUTH_NEEDED', '']) {
      expect(chapaResult(answer({ status }), expected)).toEqual({
        kind: 'pending',
      });
    }
  });
});

describe('payment gateway setting', () => {
  const saved = process.env.PAYMENT_GATEWAY;
  afterEach(() => {
    if (saved === undefined) delete process.env.PAYMENT_GATEWAY;
    else process.env.PAYMENT_GATEWAY = saved;
  });

  it('chapa only when PAYMENT_GATEWAY says so; StarPay otherwise', () => {
    process.env.PAYMENT_GATEWAY = ' Chapa ';
    expect(paymentGateway()).toBe('chapa');
    process.env.PAYMENT_GATEWAY = 'paypal';
    expect(paymentGateway()).toBe('starpay');
    delete process.env.PAYMENT_GATEWAY;
    expect(paymentGateway()).toBe('starpay');
  });

  it("reads a payment row's gateway", () => {
    expect(gatewayOf({ gateway: 'chapa' })).toBe('chapa');
    expect(gatewayOf({ gateway: 'starpay' })).toBe('starpay');
    expect(gatewayOf({ gateway: 'cash' })).toBe('cash');
    expect(gatewayOf({ gateway: 'x' })).toBeNull();
    expect(gatewayOf(null)).toBeNull();
  });
});
