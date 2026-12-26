import { Prisma } from 'src/generated/prisma/client';
import { Role, TripStatus } from 'src/generated/prisma/enums';
import { MeDetail, profileBusSelect, toProfileBus } from 'src/prisma/selects';

type Reader = Pick<Prisma.TransactionClient, 'driver' | 'trip'>;

export type StaffAssignment = Pick<MeDetail, 'driverLicense' | 'assignedBus'>;

/**
 * What a crew member's profile shows beyond the account. Used by /auth/me and
 * by the users pages.
 * - Driver: the licence on their driver record and the bus of their active
 *   driver_bus assignment.
 * - Conductor: no fixed bus (user decision), so the bus of the next or current
 *   trip they are assigned to (not cancelled or completed, not yet arrived).
 * Everyone else gets nulls.
 */
export async function staffAssignment(
  db: Reader,
  user: { id: string; role: string },
  now = new Date(),
): Promise<StaffAssignment> {
  const result: StaffAssignment = { driverLicense: null, assignedBus: null };

  if (user.role === Role.DRIVER) {
    const driver = await db.driver.findUnique({
      where: { userId: user.id },
      select: {
        licenseNumber: true,
        licenseClass: true,
        status: true,
        drivingLicensIssuedOn: true,
        drivingLicenseExpresOn: true,
        driverBuses: {
          where: { isActive: true },
          orderBy: [{ assignedAt: 'desc' }, { id: 'asc' }],
          take: 1,
          select: { bus: { select: profileBusSelect } },
        },
      },
    });
    if (driver) {
      result.driverLicense = {
        licenseNumber: driver.licenseNumber,
        licenseClass: driver.licenseClass,
        issuedOn: driver.drivingLicensIssuedOn,
        expiresOn: driver.drivingLicenseExpresOn,
        status: driver.status,
      };
      const assignment = driver.driverBuses[0];
      if (assignment) {
        result.assignedBus = { ...toProfileBus(assignment.bus), trip: null };
      }
    }
  } else if (user.role === Role.CONDUCTOR) {
    const trip = await db.trip.findFirst({
      where: {
        conductorId: user.id,
        status: { notIn: [TripStatus.cancelled, TripStatus.completed] },
        arrivalTime: { gt: now },
      },
      orderBy: [{ departureTime: 'asc' }, { id: 'asc' }],
      select: {
        departureTime: true,
        arrivalTime: true,
        originCity: { select: { cityName: true } },
        destinationCity: { select: { cityName: true } },
        bus: { select: profileBusSelect },
      },
    });
    if (trip) {
      result.assignedBus = {
        ...toProfileBus(trip.bus),
        trip: {
          departureTime: trip.departureTime,
          arrivalTime: trip.arrivalTime,
          origin: trip.originCity.cityName,
          destination: trip.destinationCity.cityName,
        },
      };
    }
  }

  return result;
}
