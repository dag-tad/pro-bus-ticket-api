/**
 * My bookings (user decisions 2026-12-29): a guest proves a phone with an SMS
 * code (asked for by phone or by booking reference, neutral reply), then a
 * 30-minute session lists the phone's bookings (every passenger as the contact
 * phone, its own seat as a passenger's phone), previews and makes a
 * cancellation as the contact phone only (AP03), and sends a ticket SMS again.
 *
 *   npm run test:db:up
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 */
import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { BookingService } from 'src/booking/booking.service';
import { BookingCancellationService } from 'src/booking/booking-cancellation.service';
import { BookingLookupLimiter } from 'src/booking/lookup-limiter';
import { ChapaClient } from 'src/booking/chapa.client';
import { GuestSessions } from 'src/booking/guest-session';
import {
  GUEST_CODE_REPLY,
  PassengerBookingsService,
} from 'src/booking/passenger-bookings.service';
import { SavedPassengersService } from 'src/booking/saved-passengers.service';
import { SeatInventoryService } from 'src/booking/seat-inventory.service';
import { StarPayClient } from 'src/booking/starpay.client';
import { PrismaService } from 'src/prisma/prisma.service';
import { PassengerProfileService } from 'src/user/passenger-profile.service';
import { FakeRedis } from './support/fake-redis';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';

// No real SMS: sendSMS resolves to "accepted" and records the call.
const mockedSendSMS = jest.fn((...args: unknown[]) => {
  void args;
  return Promise.resolve(true);
});
jest.mock('src/util/send-message', () => ({
  sendSMS: (...args: unknown[]) => mockedSendSMS(...args),
}));

const ids = {
  admin: randomUUID(),
  booker: randomUUID(),
  driverUser: randomUUID(),
  company: randomUUID(),
  policy: randomUUID(),
  city1: randomUUID(),
  city2: randomUUID(),
  terminal1: randomUUID(),
  terminal2: randomUUID(),
  model: randomUUID(),
  bus: randomUUID(),
  driver: randomUUID(),
  route: randomUUID(),
  trip: randomUUID(),
};
const CONTACT = '0911500001';
const RIDER = '0911500002';
const STRANGER = '0911500009';
const HOUR = 3_600_000;

let prisma: PrismaService;
let redis: FakeRedis;
let s: PassengerBookingsService;
let cancellations: BookingCancellationService;
let sessions: GuestSessions;
let refs = 0;

/** A booking on the seeded trip; each seat a passenger with a ticket number. */
async function booking(
  status: 'pending' | 'confirmed' | 'cancelled',
  seats: { seat: string; name: string; phone: string | null; ticket: string }[],
  opts: { paid?: boolean; contact?: string } = {},
) {
  const id = randomUUID();
  // BOOKING_REFERENCE_PATTERN: 8 characters, no 0, 1, I, L or O.
  const ref = `BT-PBTESTA${'ABCDEFGH'[refs++]}`;
  const paid = opts.paid ?? status !== 'pending';
  await prisma.$executeRaw`
    INSERT INTO bookings (id, "tripId", status, "bookingType", fare, "platformFee", "totalAmount",
                          "bookingReference", "contactPhone", "contactName", "bookerId",
                          "cancellationPolicyId", "paymentTime")
    VALUES (${id}::uuid, ${ids.trip}::uuid, ${status}::bookings_status_enum,
            ${seats.length > 1 ? 'proxy' : 'self'}::bookings_bookingtype_enum,
            ${500 * seats.length}, ${20 * seats.length}, ${500 * seats.length}, ${ref},
            ${opts.contact ?? CONTACT}, 'Hana Contact', ${ids.booker}::uuid,
            ${ids.policy}::uuid, ${paid ? new Date() : null})`;
  for (const p of seats) {
    const seatId = randomUUID();
    const passengerId = randomUUID();
    const held = status !== 'cancelled';
    await prisma.$executeRaw`
      INSERT INTO trip_seats (id, "tripId", "seatNumber", status, "bookingId")
      VALUES (${seatId}::uuid, ${ids.trip}::uuid, ${p.seat},
              ${held ? 'BOOKED' : 'AVAILABLE'}::trip_seats_status_enum,
              ${held ? id : null}::uuid)`;
    await prisma.$executeRaw`
      INSERT INTO passengers (id, "fullName", "phoneNumber")
      VALUES (${passengerId}::uuid, ${p.name}, ${p.phone})`;
    await prisma.$executeRaw`
      INSERT INTO booking_passengers ("bookingId", "passengerId", "tripSeatId", "tripId",
                                      "seatNumber", "totalAmount", "platformFee", "ticketNumber",
                                      "cancelledAt")
      VALUES (${id}::uuid, ${passengerId}::uuid, ${seatId}::uuid, ${ids.trip}::uuid, ${p.seat},
              500, 20, ${status === 'pending' ? null : p.ticket},
              ${status === 'cancelled' ? new Date() : null})`;
  }
  return ref;
}

async function seed() {
  await prisma.$executeRaw`
    INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city,
                                     status, "commissionValue", "createdAt", "updatedAt")
    VALUES (${ids.company}::uuid, 'LIC-PB', 'Selam Bus', '0911111111', 'Addis Ababa',
            'Addis Ababa', 'ACTIVE', 7.5, now(), now())`;
  await prisma.$executeRaw`
    INSERT INTO users (id, "firstName", "lastName", email, phone, password, "passwordHistory",
                       "fanNumber", realm, role, gender, "createdAt", "updatedAt")
    VALUES (${ids.admin}::uuid, 'Ada', 'Tester', 'ada@x.test', '0911000000', 'hash',
            ARRAY[]::text[], 'FAN', 'SYSTEM'::users_realm_enum, 'SUPER_ADMIN'::users_role_enum,
            'MALE', now(), now())`;
  await prisma.$executeRaw`
    INSERT INTO users (id, "firstName", "lastName", phone, realm, role, "createdAt", "updatedAt")
    VALUES (${ids.booker}::uuid, 'Hana', 'Contact', ${CONTACT}, 'PASSANGER'::users_realm_enum,
            'PASSANGER'::users_role_enum, now(), now())`;
  await prisma.$executeRaw`
    INSERT INTO users (id, "firstName", "lastName", phone, realm, role, "createdAt", "updatedAt",
                       "companyId", enabled)
    VALUES (${ids.driverUser}::uuid, 'Dawit', 'Driver', '0911000002',
            'TRANSPORT_COMPANY'::users_realm_enum, 'DRIVER'::users_role_enum, now(), now(),
            ${ids.company}::uuid, false)`;
  await prisma.$executeRaw`
    INSERT INTO cancellation_policies (id, "companyId", description, enabled, "createdAt", "updatedAt")
    VALUES (${ids.policy}::uuid, ${ids.company}::uuid, 'Standard', true, now(), now())`;
  await prisma.$executeRaw`
    INSERT INTO cancellation_policy_tiers (id, policy_tier_id, "hoursBeforeDeparture",
                                           "refundPercentage", "timeWindowLabel")
    VALUES (${randomUUID()}::uuid, ${ids.policy}::uuid, 24, 80, '>= 24h'),
           (${randomUUID()}::uuid, ${ids.policy}::uuid, 2, 50, NULL)`;
  await prisma.$executeRaw`
    INSERT INTO cities (id, region, "cityName", "createdAt", "updatedAt")
    VALUES (${ids.city1}::uuid, 'Addis Ababa', 'Addis Ababa', now(), now()),
           (${ids.city2}::uuid, 'Oromia', 'Adama', now(), now())`;
  await prisma.$executeRaw`
    INSERT INTO terminals (id, name, "isActive", "cityId", "createdAt", "updatedAt")
    VALUES (${ids.terminal1}::uuid, 'Lamberet', true, ${ids.city1}::uuid, now(), now()),
           (${ids.terminal2}::uuid, 'Adama Main', true, ${ids.city2}::uuid, now(), now())`;
  const layout = JSON.stringify([
    [
      { type: 'seat', seatNumber: '1' },
      { type: 'seat', seatNumber: '2' },
    ],
    [
      { type: 'seat', seatNumber: '3' },
      { type: 'seat', seatNumber: '4' },
    ],
  ]);
  await prisma.$executeRaw`
    INSERT INTO bus_models (id, model, manufacturer, "yearOfManufacture", "totalSeats", class,
                            "seatLayout", enabled, "createdById", "createdAt", "updatedAt")
    VALUES (${ids.model}::uuid, 'Coaster', 'Toyota', 2019, 4, 'standard', ${layout}::json, true,
            ${ids.admin}::uuid, now(), now())`;
  await prisma.$executeRaw`
    INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", status,
                       "seatLayout", "createdById", "createdAt", "updatedAt")
    VALUES (${ids.bus}::uuid, ${ids.company}::uuid, ${ids.model}::uuid, 'AA-1', '101', 'active',
            ${layout}::json, ${ids.admin}::uuid, now(), now())`;
  await prisma.$executeRaw`
    INSERT INTO drivers (id, "companyId", "userId", "licenseNumber", "licenseClass", status,
                         "createdById", "drivingLicensIssuedOn", "drivingLicenseExpresOn",
                         "createdAt", "updatedAt")
    VALUES (${ids.driver}::uuid, ${ids.company}::uuid, ${ids.driverUser}::uuid, 'L-1', 'C',
            'ACTIVE', ${ids.admin}::uuid, now(), now() + interval '1 year', now(), now())`;
  await prisma.$executeRaw`
    INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId", "destinationCityId",
                        "destinationTerminalId", description, distance, price, stops, "isActive",
                        "estimatedDurationMinutes", "createdById", "createdAt", "updatedAt")
    VALUES (${ids.route}::uuid, ${ids.company}::uuid, ${ids.city1}::uuid, ${ids.terminal1}::uuid,
            ${ids.city2}::uuid, ${ids.terminal2}::uuid, 'Express', 100, 500, '[]'::json, true,
            360, ${ids.admin}::uuid, now(), now())`;
  // Three days ahead: the 80 % tier.
  const departure = new Date(Date.now() + 72 * HOUR);
  await prisma.$executeRaw`
    INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                       "originTerminalId", "destinationCityId", "destinationTerminalId",
                       "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                       "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                       "createdAt", "updatedAt")
    VALUES (${ids.trip}::uuid, ${ids.company}::uuid, ${ids.route}::uuid, ${ids.bus}::uuid,
            ${ids.driver}::uuid, ${ids.city1}::uuid, ${ids.terminal1}::uuid, ${ids.city2}::uuid,
            ${ids.terminal2}::uuid, 360, 500, 500, 10, 10, 0, 'scheduled', ${departure},
            ${new Date(departure.getTime() + 6 * HOUR)}, now(), now())`;
}

async function errorOf(fn: () => Promise<unknown>) {
  try {
    await fn();
    return 'no error';
  } catch (e) {
    const err = e as { getStatus?: () => number; message: string };
    return { status: err.getStatus?.(), message: err.message };
  }
}

/** sendAndLog is not awaited by the service: wait for the SMS to go out. */
async function smsCount(expected: number) {
  for (let i = 0; i < 50 && mockedSendSMS.mock.calls.length < expected; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // Let anything unexpected land too.
  await new Promise((resolve) => setTimeout(resolve, 50));
  return mockedSendSMS.mock.calls.length;
}

function lastSms() {
  const call = mockedSendSMS.mock.calls.at(-1) as unknown[];
  return { phone: call[0] as string, message: call[1] as string };
}

function codeIn(message: string) {
  return /\b(\d{6})\b/.exec(message)?.[1] ?? '';
}

const bookings: Record<string, string> = {};

beforeAll(async () => {
  const url = testDatabaseUrl();
  await resetSchemaFromMigrations(url);
  prisma = new PrismaService({
    get: () => withoutTls(url),
  } as unknown as ConfigService);
  await prisma.$connect();
  await seed();

  redis = new FakeRedis();
  const r = redis as unknown as Redis;
  sessions = new GuestSessions(r);
  s = new PassengerBookingsService(prisma, sessions, r);
  const bookingService = new BookingService(
    prisma,
    new SeatInventoryService(),
    new BookingLookupLimiter(r),
    new SavedPassengersService(prisma),
    new StarPayClient(),
    new ChapaClient(),
  );
  cancellations = new BookingCancellationService(
    prisma,
    new SeatInventoryService(),
    bookingService,
    r,
  );

  // Hana books herself and Rider (proxy): Hana's phone is the contact phone.
  bookings.group = await booking('confirmed', [
    { seat: '1', name: 'Hana Contact', phone: CONTACT, ticket: '111111' },
    { seat: '2', name: 'Rider One', phone: RIDER, ticket: '222222' },
  ]);
  // A paid booking cancelled since: still listed.
  bookings.cancelled = await booking('cancelled', [
    { seat: '3', name: 'Hana Contact', phone: CONTACT, ticket: '333333' },
  ]);
  // A hold never paid: not a booking to the guest.
  bookings.pending = await booking(
    'pending',
    [{ seat: '4', name: 'Unpaid', phone: '0911500003', ticket: '' }],
    { contact: '0911500003' },
  );
}, 120000);

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(() => {
  mockedSendSMS.mockClear();
  // Fresh limits and codes for each test; sessions are made inside tests.
  redis.store.clear();
});

describe('guest code request', () => {
  it('takes exactly one key, and a booking reference rather than a ticket number', async () => {
    expect(await errorOf(() => s.requestGuestCode({}))).toEqual({
      status: 400,
      message: 'Enter either a phone number or a booking reference, not both.',
    });
    expect(
      await errorOf(() =>
        s.requestGuestCode({ phone: CONTACT, reference: bookings.group }),
      ),
    ).toMatchObject({ status: 400 });
    expect(
      await errorOf(() => s.requestGuestCode({ reference: '123456' })),
    ).toMatchObject({
      status: 400,
      message: expect.stringContaining(
        'A 6-digit ticket number cannot be used here',
      ) as string,
    });
  });

  it('gives the same reply and sends nothing when nothing matches', async () => {
    expect(await s.requestGuestCode({ phone: STRANGER })).toEqual({
      message: GUEST_CODE_REPLY,
    });
    expect(await s.requestGuestCode({ reference: 'BT-ZZZZZZZZ' })).toEqual({
      message: GUEST_CODE_REPLY,
    });
    // An unpaid hold does not count.
    expect(await s.requestGuestCode({ phone: '0911500003' })).toEqual({
      message: GUEST_CODE_REPLY,
    });
    expect(await smsCount(0)).toBe(0);
  });

  it('sends a code to a matching phone, in either spelling', async () => {
    expect(await s.requestGuestCode({ phone: '+251911500002' })).toEqual({
      message: GUEST_CODE_REPLY,
    });
    expect(await smsCount(1)).toBe(1);
    expect(lastSms().phone).toBe(RIDER);
    expect(codeIn(lastSms().message)).toMatch(/^\d{6}$/);
  });

  it('sends a reference code to the contact phone and limits requests', async () => {
    await s.requestGuestCode({ reference: bookings.group.toLowerCase() });
    expect(await smsCount(1)).toBe(1);
    expect(lastSms().phone).toBe(CONTACT);
    // 60-second cooldown on the same key, whether or not it matched.
    expect(
      await errorOf(() => s.requestGuestCode({ reference: bookings.group })),
    ).toMatchObject({ status: 429 });
  });
});

describe('guest code verification and session', () => {
  it('refuses a wrong code, then opens a session for the phone', async () => {
    await s.requestGuestCode({ phone: CONTACT });
    await smsCount(1);
    const code = codeIn(lastSms().message);
    const wrong = code === '000000' ? '000001' : '000000';
    expect(
      await errorOf(() => s.verifyGuestCode({ phone: CONTACT, code: wrong })),
    ).toEqual({ status: 401, message: 'The code is invalid or has expired.' });

    const session = await s.verifyGuestCode({ phone: CONTACT, code });
    expect(session.token).toMatch(/^[0-9a-f]{64}$/);
    expect(session.expiresInSeconds).toBe(1800);
    expect(await sessions.phoneOf(session.token)).toBe(CONTACT);
    // Single use.
    expect(
      await errorOf(() => s.verifyGuestCode({ phone: CONTACT, code })),
    ).toMatchObject({ status: 401 });

    await s.endGuestSession(session.token);
    expect(await sessions.phoneOf(session.token)).toBeNull();
  });

  it('a reference code opens a session for the contact phone', async () => {
    await s.requestGuestCode({ reference: bookings.group });
    await smsCount(1);
    const session = await s.verifyGuestCode({
      reference: bookings.group,
      code: codeIn(lastSms().message),
    });
    expect(await sessions.phoneOf(session.token)).toBe(CONTACT);
  });

  it('a code is bound to its key', async () => {
    await s.requestGuestCode({ phone: RIDER });
    await smsCount(1);
    expect(
      await errorOf(() =>
        s.verifyGuestCode({ phone: CONTACT, code: codeIn(lastSms().message) }),
      ),
    ).toMatchObject({ status: 401 });
  });
});

describe('guest bookings list', () => {
  it('the contact phone sees every passenger of its paid bookings', async () => {
    const list = await s.listGuestBookings('+251911500001');
    expect(list.phone).toBe(CONTACT);
    expect(list.totalItems).toBe(2);
    const refsSeen = list.data.map((b) => b.bookingReference).sort();
    expect(refsSeen).toEqual([bookings.cancelled, bookings.group].sort());
    const group = list.data.find((b) => b.bookingReference === bookings.group)!;
    expect(group.access).toBe('contact');
    expect(group.bookedBy).toBeNull();
    expect(group.passengers.map((p) => p.seat).sort()).toEqual(['1', '2']);
  });

  it('a passenger phone sees only its own seat, with the booker named', async () => {
    const list = await s.listGuestBookings(RIDER);
    expect(list.totalItems).toBe(1);
    const [group] = list.data;
    expect(group.bookingReference).toBe(bookings.group);
    expect(group.access).toBe('passenger');
    expect(group.bookedBy).toBe('Hana Contact');
    expect(group.passengers.map((p) => p.seat)).toEqual(['2']);
  });

  it('an unrelated phone, or an unpaid hold, lists nothing', async () => {
    expect((await s.listGuestBookings(STRANGER)).totalItems).toBe(0);
    expect((await s.listGuestBookings('0911500003')).totalItems).toBe(0);
  });
});

describe('ticket resend', () => {
  it('the contact phone resends any seat; it goes to that passenger', async () => {
    const result = await s.resendForGuest(CONTACT, bookings.group, '2');
    expect(result).toEqual({
      sent: true,
      sentTo: RIDER,
      message: `Ticket sent again to ${RIDER}.`,
    });
    expect(lastSms().phone).toBe(RIDER);
    expect(lastSms().message).toContain('Ticket no. = 222222');
    expect(lastSms().message).toContain('Booked by Hana Contact');
    // 10-minute cooldown per seat.
    expect(
      await errorOf(() => s.resendForGuest(CONTACT, bookings.group, '2')),
    ).toMatchObject({ status: 429 });
  });

  it('a passenger phone resends its own seat only', async () => {
    expect(
      await errorOf(() => s.resendForGuest(RIDER, bookings.group, '1')),
    ).toEqual({ status: 404, message: 'Booking not found.' });
    expect((await s.resendForGuest(RIDER, bookings.group, '2')).sent).toBe(
      true,
    );
    expect(
      await errorOf(() => s.resendForGuest(STRANGER, bookings.group, '2')),
    ).toMatchObject({ status: 404 });
  });

  it('the signed-in booker resends; a cancelled booking cannot be resent', async () => {
    expect(
      (await s.resendForBooker(ids.booker, bookings.group, '1')).sentTo,
    ).toBe(CONTACT);
    expect(
      await errorOf(() => s.resendForBooker(randomUUID(), bookings.group, '1')),
    ).toMatchObject({ status: 404 });
    expect(
      await errorOf(() => s.resendForGuest(CONTACT, bookings.cancelled, '3')),
    ).toMatchObject({ status: 409 });
  });

  it('three resends a day per seat', async () => {
    for (let i = 0; i < 3; i++) {
      await s.resendForGuest(CONTACT, bookings.group, '1');
      // Skip the cooldown; the daily count stays.
      for (const key of redis.store.keys()) {
        if (key.includes('ticket-resend:cooldown')) redis.store.delete(key);
      }
    }
    expect(
      await errorOf(() => s.resendForGuest(CONTACT, bookings.group, '1')),
    ).toMatchObject({ status: 429 });
  });

  it('the seller resends a sale they made, on their company only; audit-logged', async () => {
    for (const key of redis.store.keys()) {
      if (key.includes('ticket-resend')) redis.store.delete(key);
    }
    // The group booking as a counter sale by ids.booker (any user will do).
    await prisma.$executeRaw`UPDATE bookings SET "createdById" = ${ids.booker}::uuid
                             WHERE "bookingReference" = ${bookings.group}`;
    const seller = {
      userId: ids.booker,
      companyId: ids.company,
      role: 'SALES',
    };
    expect((await s.resendForSeller(seller, bookings.group, '2')).sentTo).toBe(
      RIDER,
    );
    const entry = await prisma.auditLog.findFirst({
      where: { action: 'booking.ticket_resent', actorId: ids.booker },
    });
    expect(entry).toMatchObject({
      entityType: 'booking',
      companyId: ids.company,
      details: { seat: '2' },
    });
    // Another seller, or another company: not theirs.
    expect(
      await errorOf(() =>
        s.resendForSeller(
          { ...seller, userId: randomUUID() },
          bookings.group,
          '1',
        ),
      ),
    ).toMatchObject({ status: 404 });
    expect(
      await errorOf(() =>
        s.resendForSeller(
          { ...seller, companyId: randomUUID() },
          bookings.group,
          '1',
        ),
      ),
    ).toMatchObject({ status: 404 });
  });
});

describe('passenger profile (decisions 2026-12-31)', () => {
  const profile = () => new PassengerProfileService(prisma);
  const setStatus = (ref: string, status: string) =>
    prisma.$executeRaw`UPDATE bookings SET status = ${status}::bookings_status_enum
                       WHERE "bookingReference" = ${ref}`;

  it('reads your own account; completed trips count only your own completed bookings', async () => {
    expect(await profile().get(ids.booker)).toMatchObject({
      firstName: 'Hana',
      lastName: 'Contact',
      phone: CONTACT,
      email: null,
      nationalId: null,
      city: null,
      status: 'active',
      completedTrips: 0,
    });

    // the one-seat booking is "self"; the group booking is "proxy" (not counted)
    await setStatus(bookings.cancelled, 'completed');
    await setStatus(bookings.group, 'completed');
    try {
      expect((await profile().get(ids.booker)).completedTrips).toBe(1);
    } finally {
      await setStatus(bookings.cancelled, 'cancelled');
      await setStatus(bookings.group, 'confirmed');
    }
  });

  it('edits name, email, national ID and city, clears with null, and audits field names only', async () => {
    const updated = await profile().update(
      { userId: ids.booker, role: 'PASSANGER' },
      {
        firstName: 'Hanna',
        email: 'hanna@x.test',
        nationalId: 'ETH-FYD-1',
        city: 'Adama',
      },
    );
    expect(updated).toMatchObject({
      firstName: 'Hanna',
      lastName: 'Contact',
      email: 'hanna@x.test',
      nationalId: 'ETH-FYD-1',
      city: 'Adama',
      phone: CONTACT,
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: ids.booker, action: 'user.updated' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit).toMatchObject({
      actorId: ids.booker,
      details: {
        fields: ['city', 'email', 'firstName', 'nationalId'],
        self: true,
      },
    });
    expect(JSON.stringify(audit.details)).not.toContain('ETH-FYD-1');

    const cleared = await profile().update(
      { userId: ids.booker },
      { firstName: 'Hana', email: null, nationalId: null, city: null },
    );
    expect(cleared).toMatchObject({
      firstName: 'Hana',
      email: null,
      nationalId: null,
      city: null,
    });

    expect(
      await errorOf(() => profile().update({ userId: ids.booker }, {})),
    ).toEqual({
      status: 400,
      message: 'Nothing to change.',
    });
    expect(await errorOf(() => profile().get(randomUUID()))).toMatchObject({
      status: 404,
    });
  });
});

describe('My bookings cancellation with an SMS code (runs last: it cancels the group booking)', () => {
  const contact = { kind: 'guest' as const, phone: '+251911500001' };
  const rider = { kind: 'guest' as const, phone: RIDER };

  it('previews the refund for the contact phone and the booker, and says where the code goes', async () => {
    const expected = {
      bookingReference: bookings.group,
      cancellable: true,
      reason: null,
      paid: true,
      seats: ['1', '2'],
      refundPercentage: '80',
      originalAmount: '1000.00',
      // (500 - 20 platform fee) x 80 %, per seat
      refundAmount: '768.00',
      collectFrom: 'Selam Bus',
      codeRecipient: 'contact',
      codePhoneEnding: '001',
    };
    expect(
      await cancellations.quoteMyCancellation(contact, bookings.group),
    ).toEqual(expected);
    expect(
      await cancellations.quoteMyCancellation(
        { kind: 'booker', userId: ids.booker },
        bookings.group,
      ),
    ).toEqual(expected);
    // One seat of a booking with several passengers: that passenger's phone.
    expect(
      await cancellations.quoteMyCancellation(contact, bookings.group, ['2']),
    ).toMatchObject({
      seats: ['2'],
      refundAmount: '384.00',
      codeRecipient: 'passenger',
      codePhoneEnding: '002',
    });
    expect(
      await cancellations.quoteMyCancellation(
        { kind: 'guest', phone: CONTACT },
        bookings.cancelled,
      ),
    ).toMatchObject({
      cancellable: false,
      reason: 'This booking is already cancelled.',
    });
  });

  it('a passenger may cancel only their own seat', async () => {
    expect(
      await cancellations.quoteMyCancellation(rider, bookings.group),
    ).toMatchObject({ seats: ['2'], codeRecipient: 'passenger' });
    expect(
      await errorOf(() =>
        cancellations.requestMyCancellationCode(rider, bookings.group, ['1']),
      ),
    ).toEqual({
      status: 403,
      message:
        'You can cancel only your own seat. The booker can cancel the others.',
    });
    expect(
      await errorOf(() =>
        cancellations.quoteMyCancellation(
          { kind: 'guest', phone: '0911500099' },
          bookings.group,
        ),
      ),
    ).toEqual({ status: 404, message: 'Booking not found.' });
  });

  it('refuses a cancellation without the right code, or with a code for other seats', async () => {
    await cancellations.requestMyCancellationCode(contact, bookings.group, [
      '2',
    ]);
    expect(await smsCount(1)).toBe(1);
    expect(lastSms().phone).toBe(RIDER);
    const seatCode = codeIn(lastSms().message);

    expect(
      await errorOf(() =>
        cancellations.confirmMyCancellation(contact, bookings.group, '000000'),
      ),
    ).toEqual({ status: 401, message: 'The code is invalid or has expired.' });
    // The code for seat 2 does not cancel the whole booking.
    expect(
      await errorOf(() =>
        cancellations.confirmMyCancellation(contact, bookings.group, seatCode),
      ),
    ).toEqual({ status: 401, message: 'The code is invalid or has expired.' });
    // One code request a minute per phone.
    expect(
      await errorOf(() =>
        cancellations.requestMyCancellationCode(contact, bookings.group, ['2']),
      ),
    ).toMatchObject({ status: 429 });
  });

  it("the passenger cancels their seat with the code sent to their phone, keeping the booker's reason optional", async () => {
    const sent = await cancellations.requestMyCancellationCode(
      rider,
      bookings.group,
    );
    expect(sent).toMatchObject({ recipient: 'passenger', phoneEnding: '002' });
    expect(await smsCount(1)).toBe(1);
    expect(lastSms().phone).toBe(RIDER);

    const result = await cancellations.confirmMyCancellation(
      rider,
      bookings.group,
      codeIn(lastSms().message),
      undefined,
      'change_of_plans',
    );
    expect(result).toMatchObject({
      bookingStatus: 'confirmed',
      cancelledSeats: ['2'],
      refund: { refundAmount: '384.00', collectFrom: 'Selam Bus' },
    });
  });

  it('the contact cancels the rest with the code sent to the contact phone', async () => {
    await cancellations.requestMyCancellationCode(contact, bookings.group);
    expect(await smsCount(1)).toBe(1);
    expect(lastSms().phone).toBe(CONTACT);

    const result = await cancellations.confirmMyCancellation(
      contact,
      bookings.group,
      codeIn(lastSms().message),
    );
    expect(result).toMatchObject({
      bookingStatus: 'cancelled',
      cancelledSeats: ['1'],
      refund: { refundAmount: '384.00', collectFrom: 'Selam Bus' },
    });
    const row = await prisma.booking.findFirstOrThrow({
      where: { bookingReference: bookings.group },
      select: { status: true },
    });
    expect(row.status).toBe('cancelled');
    // Still listed (it was paid), and can no longer be resent.
    expect((await s.listGuestBookings(CONTACT)).totalItems).toBe(2);
    expect(
      await errorOf(() => s.resendForGuest(CONTACT, bookings.group, '1')),
    ).toMatchObject({ status: 409 });
  });
});
