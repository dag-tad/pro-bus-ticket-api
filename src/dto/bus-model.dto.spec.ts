import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateBusModelDTO, UpdateBusModelDTO } from './bus-model.dto';

/** What the web app's bus model form sends (NewBusModelForm / EditBusModelForm). */
const webBody = () => ({
  model: 'Coaster',
  manufacturer: 'Toyota',
  yearOfManufacture: 2024,
  class: 'standard',
  fuelType: 'diesel',
  amenities: {
    wifi: true,
    tv: false,
    ac: true,
    recliningSeats: true,
    restroom: false,
    usbCharging: true,
    readingLight: false,
  },
  totalSeats: 3,
  description: 'Mid-size',
  seatLayout: [
    [
      { type: 'driver', seatNumber: null },
      { type: 'seat', seatNumber: '1' },
    ],
    [
      { type: 'seat', seatNumber: '2' },
      { type: 'aisle', seatNumber: null },
      { type: 'seat', seatNumber: '3' },
    ],
  ],
});

async function problems(cls: new () => object, body: object) {
  const dto = plainToInstance(cls, body, { enableImplicitConversion: true });
  const errors = await validate(dto, { whitelist: true });
  const flat = (list: typeof errors, path = ''): string[] =>
    list.flatMap((e) => [
      ...Object.keys(e.constraints ?? {}).map(
        (c) => `${path}${e.property}:${c}`,
      ),
      ...flat(e.children ?? [], `${path}${e.property}.`),
    ]);
  return { dto, errors: flat(errors) };
}

describe('CreateBusModelDTO (F53)', () => {
  it('accepts what the web app sends, keeping seat numbers as text', async () => {
    const { dto, errors } = await problems(CreateBusModelDTO, {
      ...webBody(),
      id: 'from-the-edit-form',
    });
    expect(errors).toEqual([]);
    const layout = (dto as CreateBusModelDTO).seatLayout;
    expect(layout[1].map((c) => c.seatNumber)).toEqual(['2', null, '3']);
    expect(dto).not.toHaveProperty('id');
  });

  it('accepts the optional fields missing and numeric seat numbers', async () => {
    const body: Record<string, unknown> = webBody();
    delete body.fuelType;
    delete body.description;
    delete body.class;
    body.seatLayout = [[{ type: 'seat', seatNumber: 7 }]];
    const { dto, errors } = await problems(CreateBusModelDTO, body);
    expect(errors).toEqual([]);
    expect((dto as CreateBusModelDTO).seatLayout[0][0].seatNumber).toBe('7');
  });

  it('refuses bad values instead of failing in the database', async () => {
    const bad = async (patch: object) =>
      (await problems(CreateBusModelDTO, { ...webBody(), ...patch })).errors;
    expect(await bad({ class: 'gold' })).toEqual(['class:isIn']);
    expect(await bad({ fuelType: 'coal' })).toEqual(['fuelType:isIn']);
    expect(await bad({ totalSeats: 0 })).toEqual(['totalSeats:min']);
    expect(await bad({ yearOfManufacture: 'soon' })).toContain(
      'yearOfManufacture:isInt',
    );
    expect(await bad({ model: '' })).toEqual(['model:isNotEmpty']);
    // the global pipe converts any value to a boolean (enableImplicitConversion): only a
    // missing amenity is caught
    const { tv, ...noTv } = webBody().amenities;
    void tv;
    expect(await bad({ amenities: noTv })).toEqual(['amenities.tv:isBoolean']);
    expect(
      await bad({ seatLayout: [[{ type: 'bed', seatNumber: '1' }]] }),
    ).toEqual(['seatLayout.0.0.type:isIn']);
    expect(await bad({ seatLayout: [{ type: 'seat' }] })).toContain(
      'seatLayout:isArray',
    );
    expect(await bad({ seatLayout: 'x' })).toContain('seatLayout:isArray');
  });
});

describe('UpdateBusModelDTO (F53)', () => {
  it('accepts some fields only, and checks those sent', async () => {
    expect(
      (await problems(UpdateBusModelDTO, { totalSeats: 4 })).errors,
    ).toEqual([]);
    expect((await problems(UpdateBusModelDTO, webBody())).errors).toEqual([]);
    expect(
      (await problems(UpdateBusModelDTO, { class: 'gold' })).errors,
    ).toEqual(['class:isIn']);
  });
});
