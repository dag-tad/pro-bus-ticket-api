import { validate } from 'class-validator';
import { CreateTripDTO } from 'src/dto/create-trip.dto';
import {
  ethiopianDayFrom,
  ethiopianDayOf,
  ethiopianDayRange,
  parsePlatformDateTime,
} from './ethiopian-time';

describe('F36: Ethiopian time (Africa/Addis_Ababa, UTC+3)', () => {
  it('reads a date-time without an offset as Ethiopian time', () => {
    expect(parsePlatformDateTime('2026-04-01T08:00')?.toISOString()).toBe(
      '2026-04-01T05:00:00.000Z',
    );
    expect(parsePlatformDateTime('2026-04-01T01:30:15')?.toISOString()).toBe(
      '2026-03-31T22:30:15.000Z',
    );
  });

  it('takes an explicit offset as given', () => {
    expect(parsePlatformDateTime('2026-04-01T08:00Z')?.toISOString()).toBe(
      '2026-04-01T08:00:00.000Z',
    );
    expect(parsePlatformDateTime('2026-04-01T08:00+01:00')?.toISOString()).toBe(
      '2026-04-01T07:00:00.000Z',
    );
  });

  it('refuses other formats and impossible dates or times', () => {
    for (const text of [
      '2026-04-01',
      '2026-04-01 08:00',
      '2026-02-30T08:00',
      '2026-04-01T24:00',
      '2026-04-01T08:60',
      'Wed Apr 01 2026 08:00:00 GMT+0300',
      '',
      undefined,
      42,
    ]) {
      expect(parsePlatformDateTime(text)).toBeNull();
    }
  });

  it('the Ethiopian day of an instant: from 21:00 UTC it is the next day', () => {
    expect(ethiopianDayOf(new Date('2026-04-01T20:59:59.999Z'))).toBe(
      '2026-04-01',
    );
    expect(ethiopianDayOf(new Date('2026-04-01T21:00:00.000Z'))).toBe(
      '2026-04-02',
    );
  });

  it('the day a client sent', () => {
    expect(ethiopianDayFrom('2026-04-01')).toBe('2026-04-01');
    // the web app: a browser Date.toString() at local midnight in Addis Ababa
    expect(
      ethiopianDayFrom('Wed Apr 01 2026 00:00:00 GMT+0300 (East Africa Time)'),
    ).toBe('2026-04-01');
    // the company form's datetime-local value
    expect(ethiopianDayFrom('2026-04-01T23:30')).toBe('2026-04-01');
    expect(ethiopianDayFrom('2026-03-31T22:00:00.000Z')).toBe('2026-04-01');
    for (const text of ['', 'undefined', 'not a date', '2026-02-30', null]) {
      expect(ethiopianDayFrom(text)).toBeNull();
    }
  });

  it('an Ethiopian day runs from 21:00 UTC the day before', () => {
    expect(ethiopianDayRange('2026-04-01')).toEqual({
      gte: new Date('2026-03-31T21:00:00.000Z'),
      lte: new Date('2026-04-01T20:59:59.999Z'),
    });
    expect(ethiopianDayRange('2026-04-01', '2026-04-03').lte).toEqual(
      new Date('2026-04-03T20:59:59.999Z'),
    );
  });
});

describe('F36: CreateTripDTO date-times', () => {
  const trip = (departureDateTime: string, arrivalDateTime: string) =>
    Object.assign(new CreateTripDTO(), { departureDateTime, arrivalDateTime });
  const problems = async (dto: CreateTripDTO) =>
    (await validate(dto))
      .filter((e) => e.property.endsWith('DateTime'))
      .flatMap((e) => Object.values(e.constraints ?? {}));

  it('accepts Ethiopian time, or a time with an offset', async () => {
    expect(
      await problems(trip('2026-04-01T08:00', '2026-04-01T12:00')),
    ).toEqual([]);
    expect(
      await problems(trip('2026-04-01T08:00+03:00', '2026-04-01T09:00Z')),
    ).toEqual([]);
  });

  it('refuses an impossible date', async () => {
    expect(
      await problems(trip('2026-02-30T08:00', '2026-03-01T12:00')),
    ).toEqual(['Date must be in format: YYYY-MM-DDTHH:MM']);
  });

  it('compares the instants: 08:00 Ethiopian time is 05:00Z', async () => {
    expect(
      await problems(trip('2026-04-01T08:00', '2026-04-01T05:20Z')),
    ).toEqual(['Arrival must be at least 30 minutes after departure']);
    expect(
      await problems(trip('2026-04-01T08:00', '2026-04-01T04:00Z')),
    ).toEqual([
      'Arrival must be at least 30 minutes after departure',
      'Departure must be before arrival',
    ]);
  });
});
