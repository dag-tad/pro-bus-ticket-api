import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { formatDecimal } from 'src/prisma/decimal';
import { companyRatings } from 'src/rating/company-ratings';
import {
  BookingStatus,
  BusClass,
  BusStatus,
  CompanyStatus,
} from 'src/generated/prisma/enums';
import { bookableTripsWhere } from './booking.service';

/** Routes count the bookable trips departing within this many days. */
export const POPULAR_WINDOW_DAYS = 7;
/** Demand is the paid bookings of the last this many days. */
export const DEMAND_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
const PAID: BookingStatus[] = [
  BookingStatus.confirmed,
  BookingStatus.completed,
];
const CLASS_ORDER: BusClass[] = [
  BusClass.sleeper,
  BusClass.lexury,
  BusClass.vip,
  BusClass.standard,
];

type CityPair = { originCityId: string; destinationCityId: string };
const pairKey = (p: CityPair) => `${p.originCityId}>${p.destinationCityId}`;

/**
 * What the passenger home screens show before a search (mobile Home):
 * popular routes and verified operators, from real trips, bookings and
 * reviews. Public; nothing personal or company-internal is returned.
 */
@Injectable()
export class DiscoveryService {
  constructor(private prisma: PrismaService) {}

  /**
   * City pairs with bookable trips in the next POPULAR_WINDOW_DAYS days (the
   * same trips search shows), most booked first: paid bookings of the last
   * DEMAND_WINDOW_DAYS days, then the number of upcoming trips, then names.
   * Each with its upcoming trip count and lowest fare (the fare a seat is
   * charged, baseFare).
   */
  async popularRoutes(limit: number, now: Date = new Date()) {
    const until = new Date(now.getTime() + POPULAR_WINDOW_DAYS * DAY_MS);
    const upcoming = await this.prisma.trip.groupBy({
      by: ['originCityId', 'destinationCityId'],
      where: {
        AND: [bookableTripsWhere(now), { departureTime: { lte: until } }],
      },
      _count: { _all: true },
      _min: { baseFare: true },
    });
    if (upcoming.length === 0) return { data: [] };

    const since = new Date(now.getTime() - DEMAND_WINDOW_DAYS * DAY_MS);
    const demandRows = await this.prisma.$queryRaw<
      (CityPair & { bookings: bigint })[]
    >`
      SELECT t."originCityId", t."destinationCityId", count(*) AS bookings
      FROM bookings b
      JOIN trips t ON t.id = b."tripId"
      WHERE b.status::text = ANY(${PAID as string[]})
        AND b."paymentTime" >= ${since}
      GROUP BY t."originCityId", t."destinationCityId"`;
    const demand = new Map(
      demandRows.map((r) => [pairKey(r), Number(r.bookings)]),
    );

    const cityIds = [
      ...new Set(
        upcoming.flatMap((r) => [r.originCityId, r.destinationCityId]),
      ),
    ];
    const cities = new Map(
      (
        await this.prisma.city.findMany({
          where: { id: { in: cityIds } },
          select: { id: true, cityName: true },
        })
      ).map((c) => [c.id, c]),
    );
    const nameOf = (id: string) => cities.get(id)?.cityName ?? '';

    const ranked = upcoming
      .map((r) => ({
        originCity: { id: r.originCityId, cityName: nameOf(r.originCityId) },
        destinationCity: {
          id: r.destinationCityId,
          cityName: nameOf(r.destinationCityId),
        },
        upcomingTrips: r._count._all,
        lowestFare: r._min.baseFare ? formatDecimal(r._min.baseFare) : null,
        // kept out of the response: booking volumes are company business
        recentBookings: demand.get(pairKey(r)) ?? 0,
      }))
      .sort(
        (a, b) =>
          b.recentBookings - a.recentBookings ||
          b.upcomingTrips - a.upcomingTrips ||
          a.originCity.cityName.localeCompare(b.originCity.cityName) ||
          a.destinationCity.cityName.localeCompare(b.destinationCity.cityName),
      );

    return {
      data: ranked.slice(0, limit).map((route) => ({
        originCity: route.originCity,
        destinationCity: route.destinationCity,
        upcomingTrips: route.upcomingTrips,
        lowestFare: route.lowestFare,
      })),
      windowDays: POPULAR_WINDOW_DAYS,
    };
  }

  /**
   * ACTIVE (approved) companies, best rated first (companies without
   * reviews last, then by name), with the bus classes of their active buses.
   */
  async operators(limit: number) {
    const companies = await this.prisma.transportCompany.findMany({
      where: { status: CompanyStatus.ACTIVE },
      select: {
        id: true,
        name: true,
        tradeName: true,
        logoUrl: true,
        buses: {
          where: { status: BusStatus.active },
          select: { model: { select: { class: true } } },
        },
      },
    });
    const ratings = await companyRatings(
      this.prisma,
      companies.map((c) => c.id),
    );
    const ratingOf = (id: string) =>
      ratings.get(id) ?? { average: null, count: 0 };

    return {
      data: companies
        .map(({ buses, ...company }) => {
          const classes = new Set(
            buses.flatMap((b) => (b.model.class ? [b.model.class] : [])),
          );
          return {
            ...company,
            rating: ratingOf(company.id),
            busClasses: CLASS_ORDER.filter((c) => classes.has(c)),
          };
        })
        .sort((a, b) => {
          const ra = a.rating.average;
          const rb = b.rating.average;
          if (ra !== rb) {
            if (ra === null) return 1;
            if (rb === null) return -1;
            return rb - ra;
          }
          return (
            b.rating.count - a.rating.count || a.name.localeCompare(b.name)
          );
        })
        .slice(0, limit),
    };
  }
}
