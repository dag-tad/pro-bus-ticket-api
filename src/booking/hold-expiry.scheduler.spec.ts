import { Logger } from '@nestjs/common';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { BookingService, EXPIRY_BATCH_SIZE } from './booking.service';
import {
  HOLD_EXPIRY_INTERVAL_MS,
  HOLD_EXPIRY_MAX_BATCHES,
  HoldExpiryScheduler,
} from './hold-expiry.scheduler';

function schedulerWith(releaseExpiredHolds: jest.Mock) {
  return new HoldExpiryScheduler({
    releaseExpiredHolds,
  } as unknown as BookingService);
}

describe('HoldExpiryScheduler', () => {
  let errorLog: jest.SpyInstance;
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    errorLog = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('releases batch after batch until a batch is not full', async () => {
    const release = jest
      .fn()
      .mockResolvedValueOnce(EXPIRY_BATCH_SIZE)
      .mockResolvedValueOnce(EXPIRY_BATCH_SIZE)
      .mockResolvedValueOnce(7);
    expect(await schedulerWith(release).run()).toBe(2 * EXPIRY_BATCH_SIZE + 7);
    expect(release).toHaveBeenCalledTimes(3);
  });

  it('nothing expired: one call', async () => {
    const release = jest.fn().mockResolvedValue(0);
    expect(await schedulerWith(release).run()).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('stops after the maximum number of batches', async () => {
    const release = jest.fn().mockResolvedValue(EXPIRY_BATCH_SIZE);
    await schedulerWith(release).run();
    expect(release).toHaveBeenCalledTimes(HOLD_EXPIRY_MAX_BATCHES);
  });

  it('a failure is logged, not thrown, and the next run starts normally', async () => {
    const release = jest
      .fn()
      .mockResolvedValueOnce(EXPIRY_BATCH_SIZE)
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValueOnce(0);
    const scheduler = schedulerWith(release);
    expect(await scheduler.run()).toBe(EXPIRY_BATCH_SIZE);
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('database unavailable'),
    );
    expect(await scheduler.run()).toBe(0);
    expect(release).toHaveBeenCalledTimes(3);
  });

  it('a tick while a run is still going does nothing', async () => {
    let finish!: (n: number) => void;
    const release = jest.fn(
      () => new Promise<number>((resolve) => (finish = resolve)),
    );
    const scheduler = schedulerWith(release);
    const first = scheduler.run();
    expect(await scheduler.run()).toBe(0);
    finish(1);
    expect(await first).toBe(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('is registered as a timed job when ScheduleModule is loaded', async () => {
    jest.useFakeTimers();
    try {
      const release = jest.fn().mockResolvedValue(0);
      const moduleRef = await Test.createTestingModule({
        imports: [ScheduleModule.forRoot()],
        providers: [
          HoldExpiryScheduler,
          {
            provide: BookingService,
            useValue: { releaseExpiredHolds: release },
          },
        ],
      }).compile();
      await moduleRef.init();

      expect(
        moduleRef.get(SchedulerRegistry).getInterval('booking-hold-expiry'),
      ).toBeDefined();
      expect(release).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(HOLD_EXPIRY_INTERVAL_MS);
      expect(release).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(HOLD_EXPIRY_INTERVAL_MS);
      expect(release).toHaveBeenCalledTimes(2);

      await moduleRef.close();
    } finally {
      jest.useRealTimers();
    }
  });
});
