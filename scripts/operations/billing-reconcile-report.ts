import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { billingAccounts, businesses, createDatabaseClient, type Database } from "@lobbystack/db";
import { PolarSubscriptionReader } from "@lobbystack/providers";
import { buildReconcileReport, readAllSubscriptions, type AppBusiness, type ReconcileReport } from "@lobbystack/shared";
import { eq } from "drizzle-orm";

/**
 * Lists every place where a business's billing account and its Polar
 * subscription disagree. It only reads: the database through the read-only
 * lobbystack_finance_export role inside a read-only transaction, and Polar
 * through PolarSubscriptionReader, which has no write methods. It changes no
 * plan. The `sync` column shows what the worker's daily billing sync changes
 * once it runs in apply mode.
 */

function printUsage(): void {
  console.log(`Usage:
  pnpm billing:reconcile-report
  pnpm billing:reconcile-report --json

Reads every Polar subscription and every business's billing account, and
prints one row for each business or subscription where they disagree. It
writes nothing to the database or to Polar.

Required env:
  LOBBYSTACK_FINANCE_EXPORT_DATABASE_URL, or DATABASE_URL with LOBBYSTACK_FINANCE_EXPORT_PASSWORD
  POLAR_ACCESS_TOKEN (a token with subscriptions:read is enough)
  POLAR_ORGANIZATION_ID
Optional env:
  POLAR_API_BASE_URL, for the sandbox
  POLAR_{STARTER,PRO}_{MONTHLY,ANNUAL}_PRODUCT_ID, to compare plans
  POLAR_EXTRA_NUMBERS_PRODUCT_ID and POLAR_PARTNER_*_PRODUCT_ID, to skip those subscriptions
`);
}

/** Every business and its billing account, read in a read-only transaction. */
export async function readAppBusinesses(db: Pick<Database, "transaction">): Promise<AppBusiness[]> {
  const rows = await db.transaction(async (tx) => tx
    .select({
      businessId: businesses.id,
      legacyId: businesses.legacyConvexId,
      accountId: billingAccounts.id,
      source: billingAccounts.source,
      customerId: billingAccounts.customerId,
      subscriptionId: billingAccounts.subscriptionId,
      plan: billingAccounts.plan,
      subscriptionState: billingAccounts.subscriptionState,
      currentPeriodEnd: billingAccounts.currentPeriodEnd,
      keptByHand: billingAccounts.planKeptByHand,
    })
    .from(businesses)
    .leftJoin(billingAccounts, eq(billingAccounts.businessId, businesses.id)), { accessMode: "read only" });
  return rows.map((row) => ({
    businessId: row.businessId,
    legacyId: row.legacyId ?? null,
    account: row.accountId === null ? null : {
      source: row.source ?? "polar",
      customerId: row.customerId ?? null,
      subscriptionId: row.subscriptionId ?? null,
      plan: row.plan ?? null,
      subscriptionState: row.subscriptionState ?? null,
      currentPeriodEnd: row.currentPeriodEnd ?? null,
      keptByHand: row.keptByHand === true,
    },
  }));
}

const date = (value: string | null | undefined) => value ? value.slice(0, 10) : "-";

/** The report as a plain-text table. */
export function formatReportTable(report: ReconcileReport): string {
  const header = ["business", "app plan", "app status", "app period end", "polar subscription", "polar product", "polar status", "polar period end", "polar ended", "matched by", "reasons", "sync"];
  const lines = report.rows.map((row) => [
    row.businessId ?? "-",
    row.app?.plan ?? "-",
    row.app?.status ?? "-",
    date(row.app?.periodEnd),
    row.polar?.subscriptionId ?? "-",
    row.polar?.product ?? "-",
    row.polar?.status ?? "-",
    date(row.polar?.periodEnd),
    date(row.polar?.endedAt),
    row.match,
    row.reasons.join("; ") || "-",
    row.skipped ? `skipped: ${row.skipped}` : row.change ? `${row.change.plan ?? "keep plan"}, ${row.change.state}` : "-",
  ]);
  const widths = header.map((title, column) => Math.max(title.length, ...lines.map((line) => line[column]!.length)));
  const render = (cells: string[]) => cells.map((cell, column) => column === cells.length - 1 ? cell : cell.padEnd(widths[column]!)).join("  ");
  const { summary } = report;
  const footer = `Mismatches: ${summary.mismatches}. Changes the billing sync makes: ${summary.changes}. Polar subscriptions read: ${summary.polarSubscriptions}, skipped: ${summary.skipped.support} support, ${summary.skipped.extraNumbers} extra numbers, ${summary.skipped.partner} partner. Billing accounts read: ${summary.businessesWithBillingAccount}.`;
  if (lines.length === 0) return footer;
  return [render(header), ...lines.map(render), "", footer].join("\n");
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required. Run with --help for the full list.`);
  return value;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({ args: argv, strict: true, options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  if (values.help) {
    printUsage();
    return;
  }
  // Without one of these, the client would fall back to DATABASE_URL's own user.
  if (!process.env.LOBBYSTACK_FINANCE_EXPORT_DATABASE_URL && !process.env.LOBBYSTACK_FINANCE_EXPORT_PASSWORD) {
    throw new Error("Set LOBBYSTACK_FINANCE_EXPORT_DATABASE_URL or LOBBYSTACK_FINANCE_EXPORT_PASSWORD, so the report reads through the read-only role.");
  }
  const reader = new PolarSubscriptionReader({
    accessToken: requireEnv("POLAR_ACCESS_TOKEN"),
    organizationId: requireEnv("POLAR_ORGANIZATION_ID"),
    ...(process.env.POLAR_API_BASE_URL ? { baseUrl: process.env.POLAR_API_BASE_URL } : {}),
  });
  const database = createDatabaseClient("lobbystack_finance_export");
  try {
    const [subscriptions, appBusinesses] = await Promise.all([readAllSubscriptions(reader), readAppBusinesses(database.db)]);
    const report = buildReconcileReport({ subscriptions, businesses: appBusinesses, env: process.env });
    console.log(values.json ? JSON.stringify(report, null, 2) : formatReportTable(report));
  } finally {
    await database.pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
