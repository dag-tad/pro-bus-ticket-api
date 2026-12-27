import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import { TripStatus as DbTripStatus } from 'src/generated/prisma/enums';
import { PrismaService } from 'src/prisma/prisma.service';
import { auditActor, recordAudit } from 'src/audit/audit-log';
import type { ScopeActor } from 'src/common/company-scope';

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;
const OPEN_TRIPS: DbTripStatus[] = [
  DbTripStatus.scheduled,
  DbTripStatus.on_time,
  DbTripStatus.delayed,
];

type Actor = ScopeActor & { userId?: string };

const name = (u: { firstName: string; lastName: string }) =>
  `${u.firstName} ${u.lastName}`.trim();

function companyOf(actor: Actor): string {
  if (!actor.companyId) {
    throw new ForbiddenException('Your account is not linked to a company.');
  }
  return actor.companyId;
}

/**
 * Which driver drives which bus (user decisions 2026-12-27): the company
 * admin assigns, changes and removes a bus's driver, for their own company
 * only; every change is audited. A bus has at most one driver and a driver
 * at most one bus, so assigning moves the driver off their previous bus and
 * the bus's previous driver off it. Trips already scheduled on the bus keep
 * their driver; new trips take the bus's current one.
 */
@Injectable()
export class DriverAssignmentService {
  constructor(private readonly prisma: PrismaService) {}

  /** Every driver and bus of the company, with who is on what. */
  async overview(actor: Actor, now = new Date()) {
    const companyId = companyOf(actor);
    const [drivers, buses, upcoming] = await Promise.all([
      this.prisma.driver.findMany({
        where: { companyId },
        select: {
          id: true,
          userId: true,
          licenseNumber: true,
          status: true,
          user: {
            select: {
              firstName: true,
              lastName: true,
              phone: true,
              enabled: true,
            },
          },
          driverBuses: {
            where: { isActive: true },
            orderBy: { assignedAt: 'desc' },
            take: 1,
            select: {
              assignedAt: true,
              bus: { select: { id: true, busNumber: true, plateNumber: true } },
            },
          },
        },
        orderBy: [{ user: { firstName: 'asc' } }, { id: 'asc' }],
      }),
      this.prisma.bus.findMany({
        where: { companyId },
        select: {
          id: true,
          busNumber: true,
          plateNumber: true,
          status: true,
          driverBuses: {
            where: { isActive: true },
            orderBy: { assignedAt: 'desc' },
            take: 1,
            select: {
              assignedAt: true,
              driver: {
                select: {
                  id: true,
                  user: { select: { firstName: true, lastName: true } },
                },
              },
            },
          },
        },
        orderBy: [{ busNumber: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.trip.groupBy({
        by: ['busId'],
        where: {
          companyId,
          status: { in: OPEN_TRIPS },
          departureTime: { gt: now },
        },
        _count: { _all: true },
      }),
    ]);
    const upcomingByBus = new Map(
      upcoming.map((r) => [r.busId, r._count._all]),
    );
    return {
      drivers: drivers.map((d) => {
        const current = d.driverBuses[0];
        return {
          id: d.id,
          userId: d.userId,
          name: name(d.user),
          phone: d.user.phone,
          enabled: d.user.enabled,
          licenseNumber: d.licenseNumber,
          status: d.status,
          bus: current ? current.bus : null,
          assignedAt: current?.assignedAt ?? null,
        };
      }),
      buses: buses.map((b) => {
        const current = b.driverBuses[0];
        return {
          id: b.id,
          busNumber: b.busNumber,
          plateNumber: b.plateNumber,
          status: b.status,
          driver: current
            ? { id: current.driver.id, name: name(current.driver.user) }
            : null,
          assignedAt: current?.assignedAt ?? null,
          upcomingTrips: upcomingByBus.get(b.id) ?? 0,
        };
      }),
    };
  }

  /** Locks the rows, as trips lock theirs: two changes never overlap. */
  private async lock(
    tx: Prisma.TransactionClient,
    busId: string,
    driverId?: string,
  ) {
    await tx.$queryRaw`SELECT id FROM buses WHERE id = ${busId}::uuid FOR UPDATE`;
    if (driverId) {
      await tx.$queryRaw`SELECT id FROM drivers WHERE id = ${driverId}::uuid FOR UPDATE`;
    }
  }

  /**
   * Puts the driver on the bus. 409 when they are already its driver; the
   * driver's previous bus and the bus's previous driver are released.
   */
  async assign(actor: Actor, busId: string, driverId: string) {
    const companyId = companyOf(actor);
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, busId, driverId);
      const [bus, driver] = await Promise.all([
        tx.bus.findFirst({
          where: { id: busId, companyId },
          select: { id: true, busNumber: true },
        }),
        tx.driver.findFirst({
          where: { id: driverId, companyId },
          select: {
            id: true,
            user: { select: { firstName: true, lastName: true } },
          },
        }),
      ]);
      if (!bus) throw new NotFoundException('Bus not found.');
      if (!driver) throw new NotFoundException('Driver not found.');

      const [busCurrent, driverCurrent] = await Promise.all([
        tx.driverBus.findFirst({
          where: { busId, isActive: true },
          select: { driverId: true },
        }),
        tx.driverBus.findFirst({
          where: { driverId, isActive: true },
          select: { busId: true },
        }),
      ]);
      if (busCurrent?.driverId === driverId) {
        throw new ConflictException(
          `${name(driver.user)} already drives bus ${bus.busNumber}.`,
        );
      }

      const now = new Date();
      await tx.driverBus.updateMany({
        where: { isActive: true, OR: [{ busId }, { driverId }] },
        data: { isActive: false, unassignedAt: now },
      });
      const created = await tx.driverBus.create({
        data: { driverId, busId, isActive: true, assignedAt: now },
        select: { assignedAt: true },
      });
      await recordAudit(tx, {
        actor: auditActor(actor),
        action: 'bus.driver_assigned',
        entityType: 'bus',
        entityId: busId,
        companyId,
        details: {
          driverId,
          previousDriverId: busCurrent?.driverId ?? null,
          driverPreviousBusId: driverCurrent?.busId ?? null,
        },
      });
      return {
        busId,
        driver: { id: driverId, name: name(driver.user) },
        assignedAt: created.assignedAt,
        previousDriverId: busCurrent?.driverId ?? null,
        driverPreviousBusId: driverCurrent?.busId ?? null,
      };
    }, TX_OPTIONS);
  }

  /** Leaves the bus without a driver. 409 when it has none. */
  async remove(actor: Actor, busId: string) {
    const companyId = companyOf(actor);
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, busId);
      const bus = await tx.bus.findFirst({
        where: { id: busId, companyId },
        select: { id: true, busNumber: true },
      });
      if (!bus) throw new NotFoundException('Bus not found.');
      const current = await tx.driverBus.findFirst({
        where: { busId, isActive: true },
        select: { driverId: true },
      });
      if (!current) {
        throw new ConflictException(
          `Bus ${bus.busNumber} has no driver assigned.`,
        );
      }
      await tx.driverBus.updateMany({
        where: { busId, isActive: true },
        data: { isActive: false, unassignedAt: new Date() },
      });
      await recordAudit(tx, {
        actor: auditActor(actor),
        action: 'bus.driver_removed',
        entityType: 'bus',
        entityId: busId,
        companyId,
        details: { driverId: current.driverId },
      });
      return { busId, removedDriverId: current.driverId };
    }, TX_OPTIONS);
  }
}
