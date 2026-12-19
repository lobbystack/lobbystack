import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { and, count, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import {
  businesses,
  calls,
  createDatabaseClient,
  enqueueOutbox,
  numberTrials,
  phoneNumbers,
  withBusinessTransaction,
  type Database,
} from "@lobbystack/db";
import { sharedSmsSender } from "@lobbystack/domain";
import { z } from "zod";

const DAY_MS = 86_400_000;

const optionsSchema = z.object({
  execute: z.boolean().default(false),
  businessId: z.guid().optional(),
  incompleteDays: z.coerce.number().int().min(1).max(90).default(3),
  inactiveDays: z.coerce.number().int().min(1).max(90).default(7),
});

export type AbandonedTrialOptions = z.infer<typeof optionsSchema>;

export type AbandonedTrialCandidate = {
  businessId: string;
  phoneNumberId: string;
  trialId: string;
  e164: string;
  countryCode: string | null;
  onboardingStage: string;
  trialStatus: string;
  createdAt: string;
  startedAt: string | null;
  reclaimScheduledAt: string | null;
  phoneCallCount: number;
  reason: "incomplete_onboarding" | "zero_calls";
};

export function parseAbandonedTrialArgs(args: string[]): AbandonedTrialOptions {
  const { values } = parseArgs({
    args,
    options: {
      execute: { type: "boolean", default: false },
      "business-id": { type: "string" },
      "incomplete-days": { type: "string" },
      "inactive-days": { type: "string" },
    },
  });
  return optionsSchema.parse({
    execute: values.execute,
    businessId: values["business-id"],
    incompleteDays: values["incomplete-days"],
    inactiveDays: values["inactive-days"],
  });
}

export function classifyAbandonedTrial(input: {
  onboardingStage: string;
  createdAt: Date;
  startedAt: Date | null;
  phoneCallCount: number;
  incompleteDays: number;
  inactiveDays: number;
  now: Date;
}): "incomplete_onboarding" | "zero_calls" | null {
  const incompleteCutoff = input.now.getTime() - input.incompleteDays * DAY_MS;
  if (input.onboardingStage !== "complete" && input.createdAt.getTime() < incompleteCutoff) {
    return "incomplete_onboarding";
  }
  const inactiveCutoff = input.now.getTime() - input.inactiveDays * DAY_MS;
  if (input.startedAt && input.startedAt.getTime() < inactiveCutoff && input.phoneCallCount === 0) {
    return "zero_calls";
  }
  return null;
}

function inferCountryPrefix(e164: string): string | null {
  if (e164.startsWith("+1")) return "US/CA";
  if (e164.startsWith("+44")) return "GB";
  if (e164.startsWith("+61")) return "AU";
  if (e164.startsWith("+64")) return "NZ";
  if (e164.startsWith("+33")) return "FR";
  if (e164.startsWith("+49")) return "DE";
  if (e164.startsWith("+34")) return "ES";
  if (e164.startsWith("+39")) return "IT";
  return null;
}

export async function findAndReleaseAbandonedTrials(
  db: Database,
  rawOptions: z.input<typeof optionsSchema>,
  now = new Date(),
  sharedSender: string | null = sharedSmsSender(),
): Promise<{ mode: "dry-run" | "execute"; scannedBusinesses: number; candidates: AbandonedTrialCandidate[]; released: number }> {
  const options = optionsSchema.parse(rawOptions);
  const businessIds = options.businessId
    ? [options.businessId]
    : await withBusinessTransaction(db, { actorType: "worker" }, async (tx) => {
        const result = await tx.execute<{ business_id: string }>(sql`select business_id from app.list_scheduler_businesses()`);
        return result.rows.map((row) => String(row.business_id));
      });

  const candidates: AbandonedTrialCandidate[] = [];
  let released = 0;

  for (const businessId of businessIds) {
    await withBusinessTransaction(db, { businessId, actorType: "worker" }, async (tx) => {
      const [entitlement] = (
        await tx.execute<{ live: boolean }>(sql`select app.has_live_entitlement(${businessId}::uuid) as live`)
      ).rows;
      if (entitlement?.live) return;

      const rows = await tx
        .select({
          trialId: numberTrials.id,
          trialStatus: numberTrials.status,
          createdAt: numberTrials.createdAt,
          startedAt: numberTrials.startedAt,
          phoneNumberId: phoneNumbers.id,
          e164: phoneNumbers.e164,
          reclaimScheduledAt: phoneNumbers.reclaimScheduledAt,
          onboardingStage: businesses.onboardingStage,
        })
        .from(numberTrials)
        .innerJoin(phoneNumbers, eq(phoneNumbers.id, numberTrials.phoneNumberId))
        .innerJoin(businesses, eq(businesses.id, numberTrials.businessId))
        .where(
          and(
            eq(numberTrials.businessId, businessId),
            inArray(numberTrials.status, ["active", "ended"]),
            eq(phoneNumbers.businessId, businessId),
            eq(phoneNumbers.status, "active"),
            eq(phoneNumbers.reclaimReason, "trial"),
            ...(sharedSender ? [ne(phoneNumbers.e164, sharedSender)] : []),
          ),
        );

      if (!rows.length) return;

      const [callCountRow] = await tx
        .select({ count: count() })
        .from(calls)
        .where(
          and(
            eq(calls.businessId, businessId),
            sql`${calls.transport} not ilike '%web%'`,
            isNotNull(calls.endedAt),
          ),
        );
      const phoneCallCount = Number(callCountRow?.count ?? 0);

      for (const row of rows) {
        const reason = classifyAbandonedTrial({
          onboardingStage: row.onboardingStage,
          createdAt: row.createdAt,
          startedAt: row.startedAt,
          phoneCallCount,
          incompleteDays: options.incompleteDays,
          inactiveDays: options.inactiveDays,
          now,
        });
        if (!reason) continue;

        candidates.push({
          businessId,
          phoneNumberId: row.phoneNumberId,
          trialId: row.trialId,
          e164: row.e164,
          countryCode: inferCountryPrefix(row.e164),
          onboardingStage: row.onboardingStage,
          trialStatus: row.trialStatus,
          createdAt: row.createdAt.toISOString(),
          startedAt: row.startedAt ? row.startedAt.toISOString() : null,
          reclaimScheduledAt: row.reclaimScheduledAt ? row.reclaimScheduledAt.toISOString() : null,
          phoneCallCount,
          reason,
        });

        if (!options.execute) continue;

        const updated = await tx
          .update(phoneNumbers)
          .set({ reclaimScheduledAt: now, updatedAt: now })
          .where(
            and(
              eq(phoneNumbers.id, row.phoneNumberId),
              eq(phoneNumbers.businessId, businessId),
              eq(phoneNumbers.status, "active"),
              eq(phoneNumbers.reclaimReason, "trial"),
              ...(sharedSender ? [ne(phoneNumbers.e164, sharedSender)] : []),
            ),
          )
          .returning({ id: phoneNumbers.id });

        if (!updated.length) continue;

        await enqueueOutbox(tx, {
          topic: "phoneNumber.reclaim",
          businessId,
          aggregateType: "phone_number",
          aggregateId: row.phoneNumberId,
          dedupeKey: `phone-number:${row.phoneNumberId}:abandoned-trial:${now.toISOString().slice(0, 10)}`,
          payload: { phoneNumberId: row.phoneNumberId },
        });
        released += 1;
      }
    });
  }

  return {
    mode: options.execute ? "execute" : "dry-run",
    scannedBusinesses: businessIds.length,
    candidates,
    released,
  };
}

async function main() {
  const options = parseAbandonedTrialArgs(process.argv.slice(2));
  const databaseUrl = process.env.LOBBYSTACK_WORKER_DATABASE_URL || process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("LOBBYSTACK_WORKER_DATABASE_URL or DATABASE_URL is required.");
  const client = createDatabaseClient("lobbystack_worker", { DATABASE_URL: databaseUrl });
  try {
    const role = await client.pool.query<{ current_user: string }>("select current_user");
    if (role.rows[0]?.current_user !== "lobbystack_worker") {
      throw new Error("Abandoned trial release requires the lobbystack_worker database role.");
    }
    const result = await findAndReleaseAbandonedTrials(client.db, options);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await client.pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
