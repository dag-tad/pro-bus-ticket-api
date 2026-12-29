import { Prisma } from 'src/generated/prisma/client';
import { CommissionType } from 'src/generated/prisma/enums';
import {
  bookingAmounts,
  seatAmounts,
  seatCommission,
  gatewayCharge,
} from './booking-amounts';

const d = (v: string) => new Prisma.Decimal(v);
const fixed = (v: string) => ({ type: CommissionType.fixed, value: d(v) });
const percent = (v: string) => ({
  type: CommissionType.percentage,
  value: d(v),
});
const asStrings = (a: {
  fare: unknown;
  platformFee: unknown;
  total: unknown;
}) =>
  [a.fare, a.platformFee, a.total].map((v) => (v as Prisma.Decimal).toFixed(2));

describe('seatAmounts', () => {
  it('no fee: the seat costs the base fare', () => {
    expect(asStrings(seatAmounts(d('350.5'), null))).toEqual([
      '350.50',
      '0.00',
      '350.50',
    ]);
  });

  it('fixed fee: added as is', () => {
    expect(asStrings(seatAmounts(d('350.50'), fixed('20')))).toEqual([
      '350.50',
      '20.00',
      '370.50',
    ]);
  });

  it('percentage fee: rounded to the cent, half-up', () => {
    // 350.50 × 7.5% = 26.2875
    expect(asStrings(seatAmounts(d('350.50'), percent('7.5')))).toEqual([
      '350.50',
      '26.29',
      '376.79',
    ]);
    // 10.70 × 7.5% = 0.8025: below the tie, down
    expect(asStrings(seatAmounts(d('10.70'), percent('7.5')))[1]).toBe('0.80');
    // 10.10 × 5% = 0.505: an exact tie goes up (floating point gives 0.50499…)
    expect(asStrings(seatAmounts(d('10.10'), percent('5')))[1]).toBe('0.51');
  });

  it('a zero fee and a 100% fee', () => {
    expect(asStrings(seatAmounts(d('250'), percent('0')))[2]).toBe('250.00');
    expect(asStrings(seatAmounts(d('250'), percent('100')))[2]).toBe('500.00');
  });
});

describe('bookingAmounts', () => {
  it('one seat: the seat amounts', () => {
    const seat = seatAmounts(d('350.50'), percent('7.5'));
    expect(asStrings(bookingAmounts(seat, 1))).toEqual(asStrings(seat));
  });

  it('several seats: the per-seat amounts times the seats, so the parts always add up', () => {
    const seat = seatAmounts(d('10.10'), percent('5'));
    const total = bookingAmounts(seat, 3);
    expect(asStrings(total)).toEqual(['30.30', '1.53', '31.83']);
    expect(total.fare.add(total.platformFee).equals(total.total)).toBe(true);
  });
});

describe('seatCommission (F43)', () => {
  const amount = (
    fare: string,
    setting: { type: CommissionType; value: Prisma.Decimal },
  ) => seatCommission(d(fare), setting).toFixed(2);

  it('a percentage of the fare, rounded half-up to the cent', () => {
    expect(amount('500', percent('7.5'))).toBe('37.50');
    expect(amount('333.33', percent('7.5'))).toBe('25.00'); // 24.99975
    expect(amount('10.10', percent('5'))).toBe('0.51'); // 0.505
    expect(amount('500', percent('0'))).toBe('0.00');
  });

  it('a fixed amount per seat, never more than the fare', () => {
    expect(amount('500', fixed('25'))).toBe('25.00');
    expect(amount('20', fixed('25'))).toBe('20.00');
    expect(amount('500', percent('100'))).toBe('500.00');
  });
});

describe('gatewayCharge: the estimated gateway fee shown at checkout (decisions 2026-12-28/29)', () => {
  it('at Chapa 2.5 % matches the fees Chapa took on real test payments, rounded half up to cents', () => {
    const a = gatewayCharge(d('2584.70'), percent('2.5'));
    expect([a.fee.toFixed(2), a.charged.toFixed(2)]).toEqual([
      '64.62',
      '2649.32',
    ]);
    const b = gatewayCharge(d('2450'), percent('2.5'));
    expect([b.fee.toFixed(2), b.charged.toFixed(2)]).toEqual([
      '61.25',
      '2511.25',
    ]);
  });

  it('charges a fixed fee once per payment, whatever the total', () => {
    const a = gatewayCharge(d('2584.70'), fixed('15'));
    expect([a.fee.toFixed(2), a.charged.toFixed(2)]).toEqual([
      '15.00',
      '2599.70',
    ]);
  });

  it('is zero at 0 %', () => {
    expect(gatewayCharge(d('900'), percent('0')).fee.toFixed(2)).toBe('0.00');
  });
});
