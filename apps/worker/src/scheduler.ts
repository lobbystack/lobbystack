import { createQueue, type JobQueue, type JobType } from "@lobbystack/jobs";

/** A job scheduler as last set in Redis; `every` is 0 once removed. */
export type Schedule = { queue: JobQueue; name: string; type: JobType; every: number; businessId: string | null };

export type SchedulerBusinessFlag =
  | "openRegistration"
  | "hasCalendar"
  | "hasInstagram"
  | "hasReclaimableNumber"
  | "hasNumberSweep"
  | "hasPendingStorage"
  | "hasWebsiteSource"
  | "hasApiHistory";

// A dormant business (see listSchedulerBusinesses) runs a job every
// `idleEvery` instead, or not at all when that is 0. The per-minute jobs only
// matter to a business someone uses. A job with `onlyWith` runs only for a
// business the scheduler's list flags with it.
const tenantSchedules: Array<{ queue: JobQueue; name: string; type: JobType; every: number; idleEvery?: number; onlyWith?: SchedulerBusinessFlag }> = [
  { queue: "maintenance", name: "privacy-retention-sweep", type: "privacy.scrubMessage", every: 60 * 60_000, idleEvery: 24 * 60 * 60_000 },
  { queue: "maintenance", name: "pending-upload-cleanup", type: "privacy.cleanupPendingUpload", every: 15 * 60_000, onlyWith: "hasPendingStorage" },
  { queue: "default", name: "calendar-reconcile", type: "calendar.reconcileBusiness", every: 15 * 60_000, onlyWith: "hasCalendar" },
  { queue: "maintenance", name: "phone-number-reclaim", type: "phoneNumber.reclaim", every: 60 * 60_000, onlyWith: "hasReclaimableNumber" },
  // A trial ends and sends its emails on time even when nobody uses the workspace.
  { queue: "maintenance", name: "number-trial-sweep", type: "numberTrial.sweep", every: 60 * 60_000, onlyWith: "hasNumberSweep" },
  // A carrier that sends no status webhook, or a webhook that never came, still gets its registration read every half hour.
  // Only a business with a registration being submitted or in review has one to read.
  { queue: "maintenance", name: "number-registration-sweep", type: "numberRegistration.sweep", every: 30 * 60_000, onlyWith: "openRegistration" },
  // Once an hour: the handler skips until the business's summary hour.
  { queue: "maintenance", name: "operator-daily-summary", type: "notification.dailySummary", every: 60 * 60_000, idleEvery: 0 },
  // A closed demo still records events (a failed claim, a call that ends late), and only this job sends them.
  { queue: "maintenance", name: "telemetry-flush", type: "telemetry.flush", every: 5 * 60_000, idleEvery: 60 * 60_000 },
  // Five minutes: a shorter backlog is a blip, not an alert.
  { queue: "maintenance", name: "outbox-backlog-sample", type: "outbox.backlogSample", every: 5 * 60_000, idleEvery: 0 },
  { queue: "maintenance", name: "unit-economics-rollup", type: "billing.refreshUnitEconomics", every: 60 * 60_000, idleEvery: 0 },
  { queue: "maintenance", name: "api-retention", type: "api.retention", every: 60 * 60_000, idleEvery: 24 * 60 * 60_000, onlyWith: "hasApiHistory" },
  // Posts each released changelog entry marked notify: true to the business's bell, within the hour of its release.
  { queue: "maintenance", name: "product-updates", type: "notification.productUpdates", every: 60 * 60_000, idleEvery: 24 * 60 * 60_000 },
  // Each website source is read again once a week, at a time its id picks; this hourly check queues the ones whose time came.
  { queue: "maintenance", name: "website-refresh", type: "knowledge.refreshWebsites", every: 60 * 60_000, idleEvery: 24 * 60 * 60_000, onlyWith: "hasWebsiteSource" },
  // Instagram tokens lapse after 60 days unless refreshed, even for a workspace nobody opens.
  { queue: "maintenance", name: "instagram-token-refresh", type: "instagram.refreshToken", every: 24 * 60 * 60_000, onlyWith: "hasInstagram" },
];

/** A business on the scheduler's list with optional capability flags. */
export type SchedulerBusiness = { id: string; active: boolean } & Partial<Record<SchedulerBusinessFlag, boolean>>;

/** Maximum Redis scheduler upserts/removals in flight at once on boot/refresh. */
const SCHEDULER_CONCURRENCY = 16;

/**
 * Brings the job schedulers in Redis in line with the business list. `applied`
 * holds what this process last set, so a refresh only calls Redis for what
 * changed: pass the same map every time. An empty map, as after a boot,
 * applies everything. Upserts and removals are idempotent, so several worker
 * processes can each keep their own map.
 */
export async function configureSchedulers(
  queues = new Map<JobQueue, ReturnType<typeof createQueue>>(),
  businesses: ReadonlyArray<SchedulerBusiness> = [],
  applied = new Map<string, Schedule>(),
): Promise<void> {
  const desired: Schedule[] = [
    { queue: "maintenance", name: "prospect-demo-expiry", type: "prospectDemo.expire", every: 60 * 60_000, businessId: null },
    { queue: "maintenance", name: "affiliate-payout", type: "affiliate.generatePayoutRun", every: 24 * 60 * 60_000, businessId: null },
    // A dead-lettered retirement must not keep a disconnected connection's tokens forever, in any business.
    { queue: "maintenance", name: "calendar-retired-sweep", type: "calendar.sweepRetired", every: 24 * 60 * 60_000, businessId: null },
    // A number a partner's business buys is charged within the hour, and again each month it's held.
    { queue: "maintenance", name: "partner-number-charges", type: "billing.chargePartnerNumbers", every: 60 * 60_000, businessId: null },
    // An extra number a business buys is charged within the hour, and again each month it's held.
    { queue: "maintenance", name: "extra-number-charges", type: "billing.chargeExtraNumbers", every: 60 * 60_000, businessId: null },
    // A Polar webhook that never arrived still reaches the plan within a day. See BILLING_SYNC_MODE.
    { queue: "maintenance", name: "polar-billing-sync", type: "billing.syncPolar", every: 24 * 60 * 60_000, businessId: null },
    // A number released at the carrier by hand leaves our books within a day, whether or not a job calls the carrier for it.
    { queue: "maintenance", name: "carrier-number-reconcile", type: "phoneNumber.reconcileCarrier", every: 24 * 60 * 60_000, businessId: null },
    // A partner's businesses pause within the hour once their 30 days after its tier ended are up, and the host deletes them within the hour at 90.
    { queue: "maintenance", name: "partner-lifecycle", type: "partnerLifecycle.advance", every: 60 * 60_000, businessId: null },
    // A partner's new domain goes live within a minute of the provider activating it; older ones are checked less often.
    { queue: "maintenance", name: "partner-domain-check", type: "partnerDomain.check", every: 60_000, businessId: null },
    // The Partner endpoints' Idempotency-Key records belong to no business, so one hourly job prunes them for every partner.
    { queue: "maintenance", name: "partner-api-retention", type: "api.partnerRetention", every: 60 * 60_000, businessId: null },
    // The free trial marks belong to no business once theirs is deleted, so one hourly job prunes them all.
    { queue: "maintenance", name: "number-trial-marks-retention", type: "numberTrial.pruneMarks", every: 60 * 60_000, businessId: null },
    // A call whose worker died keeps talking with nobody answering, so look every minute.
    { queue: "critical", name: "live-orphan-recovery", type: "live.recoverOrphans", every: 60_000, businessId: null },
  ];
  for (const business of businesses) {
    const { id: businessId, active } = business;
    for (const schedule of tenantSchedules) {
      const every = schedule.onlyWith && !business[schedule.onlyWith] ? 0 : active ? schedule.every : schedule.idleEvery ?? schedule.every;
      desired.push({ queue: schedule.queue, name: `${schedule.name}:${businessId}`, type: schedule.type, every, businessId });
    }
    // Orphan recovery used to run once per business. shortcut: this removes those schedulers at every boot, drop it once every environment has deployed it.
    desired.push({ queue: "critical", name: `live-orphan-recovery:${businessId}`, type: "live.recoverOrphans", every: 0, businessId });
  }
  const wanted = new Set(desired.map((schedule) => schedule.name));
  // A business that left the list keeps no schedulers.
  for (const schedule of applied.values()) {
    if (!wanted.has(schedule.name)) desired.push({ ...schedule, every: 0 });
  }
  const pending: Array<{ schedule: Schedule; queue: ReturnType<typeof createQueue> }> = [];
  for (const schedule of desired) {
    const queue = queues.get(schedule.queue);
    if (!queue || applied.get(schedule.name)?.every === schedule.every) continue;
    pending.push({ schedule, queue });
  }
  let nextIndex = 0;
  let firstError: unknown;
  const runWorker = async () => {
    while (nextIndex < pending.length) {
      const { schedule, queue } = pending[nextIndex++]!;
      try {
        if (schedule.every) {
          await queue.upsertJobScheduler(schedule.name, { every: schedule.every }, { name: schedule.type, data: { jobId: schedule.name, type: schedule.type, queue: schedule.queue, businessId: schedule.businessId, payload: {}, trace: {}, idempotencyKey: schedule.name, scheduled: true, recurring: true } });
        } else {
          await queue.removeJobScheduler(schedule.name);
        }
        applied.set(schedule.name, schedule);
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SCHEDULER_CONCURRENCY, pending.length) }, () => runWorker()));
  for (const name of applied.keys()) {
    if (!wanted.has(name)) applied.delete(name);
  }
  if (firstError !== undefined) throw firstError;
}
