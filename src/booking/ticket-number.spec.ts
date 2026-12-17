import { drawTicketNumber, pickTicketNumbers } from './ticket-number';

/** A draw function that returns the given values in order. */
function scripted(...values: string[]) {
  let i = 0;
  return jest.fn(() => {
    if (i >= values.length) throw new Error('script exhausted');
    return values[i++];
  });
}

describe('drawTicketNumber', () => {
  it('returns six digits, zero-padded', () => {
    for (let i = 0; i < 1000; i++) {
      expect(drawTicketNumber()).toMatch(/^\d{6}$/);
    }
  });

  it('does not repeat itself in a small sample (cryptographic source)', () => {
    const sample = new Set(Array.from({ length: 200 }, drawTicketNumber));
    // 200 draws from 1,000,000 values: a collision has probability ~2%;
    // more than two would point to a broken source.
    expect(sample.size).toBeGreaterThanOrEqual(198);
  });
});

describe('pickTicketNumbers', () => {
  it('returns one distinct number per passenger', () => {
    expect(
      pickTicketNumbers(3, new Set(), scripted('000001', '000002', '000003')),
    ).toEqual(['000001', '000002', '000003']);
  });

  it('skips numbers already issued on the trip', () => {
    const draw = scripted('111111', '222222', '333333');
    expect(pickTicketNumbers(1, new Set(['111111', '222222']), draw)).toEqual([
      '333333',
    ]);
    expect(draw).toHaveBeenCalledTimes(3);
  });

  it('never gives two passengers of one booking the same number', () => {
    expect(
      pickTicketNumbers(2, new Set(), scripted('444444', '444444', '555555')),
    ).toEqual(['444444', '555555']);
  });

  it('fails loudly instead of looping when no free number is found', () => {
    expect(() =>
      pickTicketNumbers(1, new Set(['777777']), () => '777777'),
    ).toThrow('Could not find a free ticket number after 50 draws');
  });

  it('returns nothing for no passengers', () => {
    expect(pickTicketNumbers(0, new Set(), scripted())).toEqual([]);
  });
});
