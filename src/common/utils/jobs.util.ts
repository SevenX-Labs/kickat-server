/**
 * Scheduled jobs run unless JOBS_ENABLED is "false". Used while two servers share one database,
 * so only one of them runs the jobs.
 */
export function jobsEnabled(): boolean {
  return process.env.JOBS_ENABLED?.trim().toLowerCase() !== 'false';
}
