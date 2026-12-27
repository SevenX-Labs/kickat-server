import { Injectable } from '@nestjs/common';
import { Cron, ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { jobsEnabled } from './jobs.util';

@Injectable()
class SomeJob {
  @Cron('0 0 1 1 *')
  run() {}
}

describe('JOBS_ENABLED', () => {
  const before = process.env.JOBS_ENABLED;
  afterEach(() => {
    if (before === undefined) delete process.env.JOBS_ENABLED;
    else process.env.JOBS_ENABLED = before;
  });

  it.each([
    [undefined, 1],
    ['', 1],
    ['true', 1],
    ['false', 0],
    [' False ', 0],
  ])('%p starts %i job(s)', async (value, count) => {
    if (value === undefined) delete process.env.JOBS_ENABLED;
    else process.env.JOBS_ENABLED = value;
    const module = await Test.createTestingModule({
      imports: [ScheduleModule.forRoot({ cronJobs: jobsEnabled() })],
      providers: [SomeJob],
    }).compile();
    const app = await module.createNestApplication().init();
    expect(app.get(SchedulerRegistry).getCronJobs().size).toBe(count);
    await app.close();
  });
});
