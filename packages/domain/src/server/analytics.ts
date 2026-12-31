import { and, countDistinct, eq, gte, inArray, lt, not, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { DateTime, IANAZone } from "luxon";

import { agentOfRow, agents, appointments, businesses, calls, conversations, messages, services, withBusinessTransaction, type DatabaseTransaction } from "@lobbystack/db";
import { DEFAULT_WEB_CALL_MAX_DURATION_MS, discountedAmount, isNonBillableCallDisposition, MAX_PHONE_CALL_MS, MIN_BILLABLE_VOICE_DURATION_SECONDS, nonBillableCallDispositions, servicePriceFromColumns, type ServicePriceType } from "@lobbystack/shared";

import { requireBusinessMembership } from "../authz";
import { listActiveAgentsInTransaction } from "./agents";
import type { DomainContext } from "./context";
import type { AgentActionChannel } from "./agentActions";

export const analyticsGranularities = ["hour", "day", "week", "month", "year"] as const;
export type AnalyticsGranularity = (typeof analyticsGranularities)[number];

const analyticsGranularitySql = {
  hour: sql`'hour'`,
  day: sql`'day'`,
  week: sql`'week'`,
  month: sql`'month'`,
  year: sql`'year'`,
} satisfies Record<AnalyticsGranularity, SQL>;

/** A business's time zone, or UTC when it holds no zone Luxon and PostgreSQL know. */
export function analyticsTimeZone(value: string | null | undefined): string {
  return value && IANAZone.isValidZone(value) ? value : "UTC";
}

/**
 * The start of the bucket a timestamp falls in, counted on the business's
 * wall clock: days, Sunday weeks, months and years begin at its midnight.
 * @internal Exported for focused SQL regression coverage.
 */
export function analyticsBucketExpression(column: SQLWrapper, granularity: AnalyticsGranularity, timeZone = "UTC"): SQL<Date> {
  const local = sql`(${column} at time zone ${timeZone})`;
  if (granularity === "week") {
    return sql<Date>`((date_trunc('week', ${local} + interval '1 day') - interval '1 day') at time zone ${timeZone})`;
  }
  return sql<Date>`(date_trunc(${analyticsGranularitySql[granularity]}, ${local}) at time zone ${timeZone})`;
}

/** Channel buckets for the Analytics channels card, in display order. */
export const analyticsChannels = ["phone_call", "web_call", "sms", "web_chat", "other"] as const;
export type AnalyticsChannel = (typeof analyticsChannels)[number];

/** Calls split on transport, like voiceChannelForTransport: anything over the browser is a web call. */
export function analyticsCallChannel(transport: string): AnalyticsChannel {
  return transport.toLowerCase().includes("web") ? "web_call" : "phone_call";
}

/**
 * Messages count toward their conversation's channel, so staff replies and
 * voice messages land with the chat, text thread, or call they belong to.
 * A call's conversation is always `voice`.
 */
export function analyticsMessageChannel(channel: string): AnalyticsChannel {
  const value = channel.trim().toLowerCase();
  if (value === "sms") return "sms";
  if (value === "web_chat" || value === "widget") return "web_chat";
  if (value === "voice" || value === "phone") return "phone_call";
  if (value.includes("web")) return "web_call";
  return "other";
}

/**
 * The channels the agent books on. Bookings from the public API, MCP,
 * or the dashboard come from people, so they don't count toward booked value.
 */
export const analyticsAgentBookingChannels = ["voice", "web_voice", "web_chat", "instagram", "sms"] as const satisfies readonly AgentActionChannel[];

/**
 * What one booking of a service adds to booked value, in the currency's
 * smallest unit, after the service's discount: a fixed price at its price, a
 * "from" price at its minimum, a range at its low end. A price set in person,
 * or no price at all, adds nothing and returns null.
 */
export function analyticsBookedValueMinor(service: { priceType: ServicePriceType; priceMinor: number | null; priceMaxMinor: number | null; discountPercent?: number | null }): number | null {
  // The currency only labels the price, and the amount is all this needs.
  const price = servicePriceFromColumns({ ...service, discountPercent: Number(service.discountPercent ?? 0) }, "XXX");
  if (!price || price.type === "in_person") return null;
  return discountedAmount(price.amountMinor, price.discountPercent ?? 0);
}

/** Appointments with the same price, channel, status and period, counted together. */
export type AnalyticsBookingGroup = {
  current: boolean;
  sourceChannel: string;
  status: string;
  priceType: ServicePriceType;
  priceMinor: number | null;
  priceMaxMinor: number | null;
  discountPercent: number | null;
  count: number;
};

/**
 * Booked value for the current and previous periods: the agent's
 * bookings that weren't cancelled, priced by analyticsBookedValueMinor.
 * Appointments don't keep the price they were booked at, so this uses each
 * service's current price.
 */
export function summarizeAnalyticsBookedValue(groups: AnalyticsBookingGroup[]): { current: number; previous: number } {
  const total = { current: 0, previous: 0 };
  for (const group of groups) {
    if (group.status === "canceled") continue;
    if (!(analyticsAgentBookingChannels as readonly string[]).includes(group.sourceChannel)) continue;
    const value = analyticsBookedValueMinor(group);
    if (value === null) continue;
    total[group.current ? "current" : "previous"] += value * group.count;
  }
  return total;
}

/** Ended calls with the same exclusion inputs and period, added together. */
export type AnalyticsCallGroup = {
  current: boolean;
  /** Only a disposition billing exempts; null for any other. */
  disposition: string | null;
  billingExcluded: boolean;
  transferred: boolean;
  /** The shorter of each call's provider and measured length, in whole seconds, capped at MIN_BILLABLE_VOICE_DURATION_SECONDS. */
  shortestSeconds: number;
  seconds: number;
  calls: number;
};

/**
 * Whether a call counts toward time saved. It follows the billing exemptions
 * in billableVoiceSeconds: spam and calls under ten seconds don't count, and
 * neither do calls that never bill, such as prospect demos.
 */
export function isAnalyticsHandledCall(call: { disposition: string | null; billingExcluded: boolean; shortestSeconds: number }): boolean {
  return !call.billingExcluded && !isNonBillableCallDisposition(call.disposition) && call.shortestSeconds >= MIN_BILLABLE_VOICE_DURATION_SECONDS;
}

type HandledCallTotals = { seconds: number; calls: number; withoutTransfer: number };

/** Talk time and call counts for the calls the agent handled, per period. */
export function summarizeAnalyticsHandledCalls(groups: AnalyticsCallGroup[]): { current: HandledCallTotals; previous: HandledCallTotals } {
  const totals = { current: { seconds: 0, calls: 0, withoutTransfer: 0 }, previous: { seconds: 0, calls: 0, withoutTransfer: 0 } };
  for (const group of groups) {
    if (!isAnalyticsHandledCall(group)) continue;
    const period = totals[group.current ? "current" : "previous"];
    period.seconds += Math.max(0, group.seconds);
    period.calls += group.calls;
    if (!group.transferred) period.withoutTransfer += group.calls;
  }
  totals.current.seconds = Math.round(totals.current.seconds);
  totals.previous.seconds = Math.round(totals.previous.seconds);
  return totals;
}

/** A share from 0 to 100 with one decimal, or null with nothing to share. */
export function analyticsPercent(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;
}

/** One agent's calls and chats in the current period. */
export type AnalyticsAgentCounts = { id: string; name: string; archived: boolean; calls: number; chats: number };

/** The conversation channels an agent chats on: texts, website chats and Instagram. */
export const analyticsAgentChatChannels = ["sms", "web_chat", "instagram"] as const;

type AgentCountRow = { agentId: string; name: string; archived: boolean; total: number | string };

/**
 * Every active agent in the business's order, then any archived agent that
 * still had calls or chats in the period, each with both counts.
 */
export function summarizeAnalyticsAgents(active: ReadonlyArray<{ id: string; name: string }>, callRows: AgentCountRow[], chatRows: AgentCountRow[]): AnalyticsAgentCounts[] {
  const byId = new Map<string, AnalyticsAgentCounts>(active.map((agent) => [agent.id, { id: agent.id, name: agent.name, archived: false, calls: 0, chats: 0 }]));
  for (const [rows, field] of [[callRows, "calls"], [chatRows, "chats"]] as const) {
    for (const row of rows) {
      const entry = byId.get(row.agentId) ?? { id: row.agentId, name: row.name, archived: row.archived, calls: 0, chats: 0 };
      entry[field] += Number(row.total);
      byId.set(row.agentId, entry);
    }
  }
  return [...byId.values()];
}

export type AnalyticsInput = {
  userId: string;
  businessId: string;
  from: Date;
  to: Date;
  previousFrom: Date;
  granularity: AnalyticsGranularity;
  /** The business's time zone; getAnalytics reads it from the business. */
  timeZone?: string;
};

function bucketKey(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function analyticsBucketStart(value: Date, granularity: AnalyticsGranularity, timeZone: string): DateTime {
  const local = DateTime.fromJSDate(value, { zone: timeZone });
  if (granularity === "week") return local.startOf("day").minus({ days: local.weekday % 7 });
  return local.startOf(granularity);
}

/** @internal Exported for deterministic empty-series regression coverage. */
export function analyticsBucketStarts(from: Date, to: Date, granularity: AnalyticsGranularity, timeZone = "UTC"): string[] {
  const result: string[] = [];
  const step = { hour: { hours: 1 }, day: { days: 1 }, week: { weeks: 1 }, month: { months: 1 }, year: { years: 1 } }[granularity];
  for (let cursor = analyticsBucketStart(from, granularity, timeZone), count = 0; cursor.toJSDate() < to && count < 500; cursor = cursor.plus(step), count += 1) {
    result.push(bucketKey(cursor.toJSDate()));
  }
  return result;
}

/** Bounded aggregate output; message histories stay in PostgreSQL. */
export function analyticsResponseQuery(input: AnalyticsInput): SQL {
  const bucket = analyticsBucketExpression(sql`created_at`, input.granularity, analyticsTimeZone(input.timeZone));
  return sql`with period as materialized (
    select id, conversation_id, created_at, direction from messages
    where business_id = ${input.businessId}::uuid
      and created_at >= ${input.previousFrom.toISOString()}::timestamptz
      and created_at < ${input.to.toISOString()}::timestamptz
      and (direction = 'inbound' or (direction = 'outbound' and ai_generated))
  ), seeds as (
    select seed.* from (select distinct conversation_id from period) active
    cross join lateral (
      select id, conversation_id, created_at, direction from messages
      where business_id = ${input.businessId}::uuid and conversation_id = active.conversation_id
        and created_at < ${input.previousFrom.toISOString()}::timestamptz
        and (direction = 'inbound' or (direction = 'outbound' and ai_generated))
      order by created_at desc, id desc limit 1
    ) seed
  ), ordered as (
    select *, lag(direction) over conversation as previous_direction,
      lag(created_at) over conversation as previous_at
    from (select * from seeds union all select * from period) relevant
    window conversation as (partition by conversation_id order by created_at, id)
  ), responses as (
    select case when created_at >= ${input.from.toISOString()}::timestamptz
      then ${bucket} else null end as bucket,
      greatest(0, round(extract(epoch from created_at - previous_at))) as seconds
    from ordered where direction = 'outbound' and previous_direction = 'inbound'
      and created_at >= ${input.previousFrom.toISOString()}::timestamptz
  ) select bucket, sum(seconds) as seconds, count(*) as count from responses group by bucket`;
}

type ActivityRow = {
  kind: string; bucket: Date | string | null; category: string | null;
  current: string; previous: string; averageSeconds: string; previousAverageSeconds: string;
};

/** One scan per activity table supplies totals, series, outcomes and channels. */
function activityQuery(source: SQL): SQL {
  return sql`with activity as (${source})
    select case when grouping(bucket) = 0 then 'bucket'
      when grouping(outcome) = 0 then 'outcome'
      when grouping(channel) = 0 then 'channel' else 'total' end as kind,
      bucket, coalesce(outcome, channel) as category,
      count(*) filter (where current) as current,
      count(*) filter (where not current) as previous,
      coalesce(round(avg(duration) filter (where current)), 0) as "averageSeconds",
      coalesce(round(avg(duration) filter (where not current)), 0) as "previousAverageSeconds"
    from activity group by grouping sets ((bucket), (outcome), (channel), ())`;
}

export type AnalyticsResultsInput = { businessId: string; from: Date; to: Date; previousFrom: Date };

/** What the agent booked and saved: booked value, time saved and the share of calls without a transfer, each with the previous period. */
export type AnalyticsResults = {
  /** In the business currency's smallest unit. */
  bookedValue: { current: number; previous: number; currency: string };
  timeSavedSeconds: { current: number; previous: number };
  /** Null when no calls count yet. */
  callsWithoutTransferPercent: { current: number | null; previous: number | null };
};

async function queryBookingGroups(tx: DatabaseTransaction, input: AnalyticsResultsInput) {
  const rows = (await tx.execute<Omit<AnalyticsBookingGroup, "priceMinor" | "priceMaxMinor" | "discountPercent" | "count"> & { priceMinor: string | number | null; priceMaxMinor: string | number | null; discountPercent: string | number | null; count: string }>(sql`
    select ${appointments.createdAt} >= ${input.from.toISOString()}::timestamptz as current,
      ${appointments.sourceChannel} as "sourceChannel", ${appointments.status} as status,
      ${services.priceType} as "priceType", ${services.priceMinor} as "priceMinor", ${services.priceMaxMinor} as "priceMaxMinor",
      ${services.discountPercent} as "discountPercent", count(*) as count
    from ${appointments} inner join ${services} on ${services.id} = ${appointments.serviceId} and ${services.businessId} = ${input.businessId}::uuid
    where ${appointments.businessId} = ${input.businessId}::uuid
      and ${appointments.createdAt} >= ${input.previousFrom.toISOString()}::timestamptz and ${appointments.createdAt} < ${input.to.toISOString()}::timestamptz
    group by 1, 2, 3, 4, 5, 6, 7
  `)).rows;
  const nullableNumber = (value: string | number | null) => value === null ? null : Number(value);
  return summarizeAnalyticsBookedValue(rows.map((row) => ({
    ...row,
    priceMinor: nullableNumber(row.priceMinor),
    priceMaxMinor: nullableNumber(row.priceMaxMinor),
    discountPercent: nullableNumber(row.discountPercent),
    count: Number(row.count),
  })));
}

async function queryHandledCalls(tx: DatabaseTransaction, input: AnalyticsResultsInput) {
  // Like billing, a call lasts the provider's duration, or the measured media time when the provider reported none.
  const measuredSeconds = sql`extract(epoch from ${calls.endedAt} - coalesce(${calls.mediaStartedAt}, ${calls.startedAt}))`;
  const rows = (await tx.execute<{ current: boolean; disposition: string | null; billingExcluded: boolean; transferred: boolean; shortestSeconds: string; seconds: string; calls: string }>(sql`
    with ended as (
      select ${calls.startedAt} >= ${input.from.toISOString()}::timestamptz as current,
        case when ${calls.disposition} in (${sql.join(nonBillableCallDispositions.map((value) => sql`${value}`), sql`, `)}) then ${calls.disposition} end as disposition,
        ${calls.billingExcluded} as billing_excluded,
        (${calls.status} = 'transferred' or ${calls.transferState} in ('referred', 'completed')) as transferred,
        coalesce(${calls.providerDurationSeconds}, ${measuredSeconds}) as duration,
        ${measuredSeconds} as measured
      from ${calls}
      where ${calls.businessId} = ${input.businessId}::uuid and ${calls.endedAt} is not null
        and ${calls.startedAt} >= ${input.previousFrom.toISOString()}::timestamptz and ${calls.startedAt} < ${input.to.toISOString()}::timestamptz
    )
    select current, disposition, billing_excluded as "billingExcluded", transferred,
      floor(least(duration, measured, ${sql.raw(String(MIN_BILLABLE_VOICE_DURATION_SECONDS))})) as "shortestSeconds",
      coalesce(sum(duration), 0) as seconds, count(*) as calls
    from ended group by 1, 2, 3, 4, 5
  `)).rows;
  return summarizeAnalyticsHandledCalls(rows.map((row) => ({ ...row, shortestSeconds: Number(row.shortestSeconds), seconds: Number(row.seconds), calls: Number(row.calls) })));
}

function buildAnalyticsResults(currency: string, bookedValue: { current: number; previous: number }, handledCalls: { current: HandledCallTotals; previous: HandledCallTotals }): AnalyticsResults {
  return {
    bookedValue: { currency, ...bookedValue },
    timeSavedSeconds: { current: handledCalls.current.seconds, previous: handledCalls.previous.seconds },
    callsWithoutTransferPercent: {
      current: analyticsPercent(handledCalls.current.withoutTransfer, handledCalls.current.calls),
      previous: analyticsPercent(handledCalls.previous.withoutTransfer, handledCalls.previous.calls),
    },
  };
}

/**
 * Booked value, time saved and calls without transfer for a period and the one
 * before it. Analytics reads them for the dates picked, and Home for the last 30 days.
 * Runs in the caller's business transaction.
 */
export async function readAnalyticsResults(tx: DatabaseTransaction, input: AnalyticsResultsInput): Promise<AnalyticsResults> {
  const bookedValue = await queryBookingGroups(tx, input);
  const handledCalls = await queryHandledCalls(tx, input);
  const [business] = await tx.select({ currency: businesses.currency }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1);
  return buildAnalyticsResults(business?.currency ?? "USD", bookedValue, handledCalls);
}

export async function getAnalytics(context: DomainContext, analyticsInput: AnalyticsInput) {
  const actor = { ...analyticsInput, actorType: "operator" as const };
  // Drizzle PgTransaction (passed by rollback-based integration tests) shares one
  // pg client; only run parallel transactions when context.db is a pooled database.
  const isNestedTransaction = typeof (context.db as { nestedIndex?: unknown }).nestedIndex === "number";

  const { timeZone, currency, activeAgents } = await withBusinessTransaction(context.db, actor, async (tx) => {
    await requireBusinessMembership(tx, analyticsInput);
    const [business] = await tx.select({ timezone: businesses.timezone, currency: businesses.currency }).from(businesses).where(eq(businesses.id, analyticsInput.businessId)).limit(1);
    const active = await listActiveAgentsInTransaction(tx, analyticsInput.businessId);
    return { timeZone: analyticsTimeZone(business?.timezone), currency: business?.currency ?? "USD", activeAgents: active };
  });

  const input = { ...analyticsInput, timeZone };
  const callBucket = analyticsBucketExpression(calls.startedAt, input.granularity, timeZone);
  const appointmentBucket = analyticsBucketExpression(appointments.startsAt, input.granularity, timeZone);
  const messageBucket = analyticsBucketExpression(messages.createdAt, input.granularity, timeZone);
  // A call still open a minute past its max duration lost its worker or gateway, so it counts as missed, not live.
  // A transfer counts once the call went out: one only requested, never started or failed stayed with the agent.
  const outcomeKey = sql<string>`case
    when ${calls.status} = 'transferred' or ${calls.transferState} in ('referred', 'completed') then 'transferred'
    when ${calls.endedAt} is null and ${calls.status} in ('started', 'in_progress') and ${calls.startedAt} >= current_timestamp - (case when ${calls.transport} = 'web_voice' then coalesce(${calls.webCallMaxDurationMs}, ${sql.raw(String(DEFAULT_WEB_CALL_MAX_DURATION_MS))}) else ${sql.raw(String(MAX_PHONE_CALL_MS))} end + 60000) * interval '1 millisecond' then 'live'
    when lower(coalesce(${calls.disposition}, '')) similar to '%(miss|voicemail|busy|no_answer)%' or lower(${calls.status}) like '%failed%' then 'missed'
    when ${calls.providerDurationSeconds} > 0 or ${calls.status} = 'completed' then 'completed'
    else 'missed' end`;
  // Like Home's call list: the provider's duration, else the time from start to end, and none while the call is open.
  const callDurationSeconds = sql`coalesce(${calls.providerDurationSeconds}, case when ${calls.endedAt} is null then 0 else greatest(0, round(extract(epoch from ${calls.endedAt} - ${calls.startedAt}))) end)`;

  const readCallsGroup = async (tx: DatabaseTransaction) => {
    const callRows = (await tx.execute<ActivityRow>(activityQuery(sql`
      select ${callBucket} as bucket, ${outcomeKey} as outcome,
        ${calls.transport} as channel,
        ${calls.startedAt} >= ${input.from.toISOString()}::timestamptz as current,
        ${callDurationSeconds} as duration
      from ${calls}
      where ${calls.businessId} = ${input.businessId}::uuid and not ${calls.billingExcluded}
        and ${calls.startedAt} >= ${input.previousFrom.toISOString()}::timestamptz and ${calls.startedAt} < ${input.to.toISOString()}::timestamptz
    `))).rows;
    // Per agent over the current period only. A row the agent backfill hasn't reached counts for the default agent.
    const agentCallRows = await tx.select({ agentId: agents.id, name: agents.name, archived: sql<boolean>`${agents.archivedAt} is not null`, total: sql<number>`count(*)` })
      .from(calls).innerJoin(agents, agentOfRow(calls.businessId, calls.agentId))
      .where(and(eq(calls.businessId, input.businessId), not(calls.billingExcluded), gte(calls.startedAt, input.from), lt(calls.startedAt, input.to)))
      .groupBy(agents.id, agents.name, agents.archivedAt);
    return { callRows, agentCallRows };
  };

  const readAppointmentsGroup = async (tx: DatabaseTransaction) => {
    const appointmentRows = (await tx.execute<ActivityRow>(activityQuery(sql`
      select ${appointmentBucket} as bucket, null::text as outcome, null::text as channel,
        ${appointments.startsAt} >= ${input.from.toISOString()}::timestamptz as current, null::integer as duration
      from ${appointments} where ${appointments.businessId} = ${input.businessId}::uuid
        and ${appointments.startsAt} >= ${input.previousFrom.toISOString()}::timestamptz and ${appointments.startsAt} < ${input.to.toISOString()}::timestamptz
    `))).rows;
    const bookedValue = await queryBookingGroups(tx, input);
    return { appointmentRows, bookedValue };
  };

  const readMessagesGroup = async (tx: DatabaseTransaction) => {
    const messageRows = (await tx.execute<ActivityRow>(activityQuery(sql`
      select ${messageBucket} as bucket, null::text as outcome, coalesce(${conversations.channel}, ${messages.channel}) as channel,
        ${messages.createdAt} >= ${input.from.toISOString()}::timestamptz as current, null::integer as duration
      from ${messages} left join ${conversations} on ${conversations.id} = ${messages.conversationId} and ${conversations.businessId} = ${input.businessId}::uuid
      where ${messages.businessId} = ${input.businessId}::uuid
        and ${messages.createdAt} >= ${input.previousFrom.toISOString()}::timestamptz and ${messages.createdAt} < ${input.to.toISOString()}::timestamptz
    `))).rows;
    // A chat counts once in the period however many messages it had.
    const agentChatRows = await tx.select({ agentId: agents.id, name: agents.name, archived: sql<boolean>`${agents.archivedAt} is not null`, total: countDistinct(conversations.id) })
      .from(messages)
      .innerJoin(conversations, and(eq(conversations.id, messages.conversationId), eq(conversations.businessId, messages.businessId)))
      .innerJoin(agents, agentOfRow(conversations.businessId, conversations.agentId))
      .where(and(eq(messages.businessId, input.businessId), gte(messages.createdAt, input.from), lt(messages.createdAt, input.to), inArray(conversations.channel, [...analyticsAgentChatChannels])))
      .groupBy(agents.id, agents.name, agents.archivedAt);
    return { messageRows, agentChatRows };
  };

  const readResponseAndHandledGroup = async (tx: DatabaseTransaction) => {
    const handledCalls = await queryHandledCalls(tx, input);
    const responseRows = (await tx.execute<{ bucket: Date | string | null; seconds: string; count: string }>(analyticsResponseQuery(input))).rows;
    return { handledCalls, responseRows };
  };

  const [callsGroup, appointmentsGroup, messagesGroup, responseGroup] = isNestedTransaction
    ? await withBusinessTransaction(context.db, actor, async (tx) => [
      await readCallsGroup(tx),
      await readAppointmentsGroup(tx),
      await readMessagesGroup(tx),
      await readResponseAndHandledGroup(tx),
    ] as const)
    : await Promise.all([
      withBusinessTransaction(context.db, actor, readCallsGroup),
      withBusinessTransaction(context.db, actor, readAppointmentsGroup),
      withBusinessTransaction(context.db, actor, readMessagesGroup),
      withBusinessTransaction(context.db, actor, readResponseAndHandledGroup),
    ]);

  const { callRows, agentCallRows } = callsGroup;
  const { appointmentRows, bookedValue } = appointmentsGroup;
  const { messageRows, agentChatRows } = messagesGroup;
  const { handledCalls, responseRows } = responseGroup;
  const agentCounts = summarizeAnalyticsAgents(activeAgents, agentCallRows, agentChatRows);
  const results = buildAnalyticsResults(currency, bookedValue, handledCalls);

  const callTotals = callRows.find(row => row.kind === "total");
  const appointmentTotals = appointmentRows.find(row => row.kind === "total");
  const messageTotals = messageRows.find(row => row.kind === "total");
  const seriesRows = (rows: ActivityRow[]) => rows.filter(row => row.kind === "bucket" && Number(row.current) > 0).map(row => ({ bucket: row.bucket!, count: Number(row.current) }));
  const callSeries = seriesRows(callRows), appointmentSeries = seriesRows(appointmentRows), messageSeries = seriesRows(messageRows);
  const outcomes = callRows.filter(row => row.kind === "outcome").map(row => ({ outcome: row.category, count: row.current }));
  const channelRows = (rows: ActivityRow[]) => rows.filter(row => row.kind === "channel").map(row => ({ channel: row.category ?? "", count: row.current }));
  // Every current call and message lands in exactly one bucket, so the buckets add up to calls plus messages.
  const channels = Object.fromEntries(analyticsChannels.map((channel) => [channel, 0])) as Record<AnalyticsChannel, number>;
  for (const row of channelRows(callRows)) channels[analyticsCallChannel(row.channel)] += Number(row.count);
  for (const row of channelRows(messageRows)) channels[analyticsMessageChannel(row.channel)] += Number(row.count);

  const responseBuckets = new Map<string, number>();
  let currentSeconds = 0, currentCount = 0, previousSeconds = 0, previousCount = 0;
  for (const row of responseRows) {
    const seconds = Number(row.seconds), count = Number(row.count);
    if (row.bucket === null) { previousSeconds += seconds; previousCount += count; }
    else {
      currentSeconds += seconds; currentCount += count;
      responseBuckets.set(bucketKey(row.bucket), Math.round(seconds / count));
    }
  }

  const buckets = new Map<string, { bucket: string; calls: number; appointments: number; messages: number }>();
  for (const key of analyticsBucketStarts(input.from, input.to, input.granularity, timeZone)) {
    buckets.set(key, { bucket: key, calls: 0, appointments: 0, messages: 0 });
  }
  for (const row of callSeries) buckets.set(bucketKey(row.bucket), { bucket: bucketKey(row.bucket), calls: Number(row.count), appointments: 0, messages: 0 });
  for (const row of appointmentSeries) {
    const key = bucketKey(row.bucket);
    const current = buckets.get(key) ?? { bucket: key, calls: 0, appointments: 0, messages: 0 };
    current.appointments = Number(row.count);
    buckets.set(key, current);
  }
  for (const row of messageSeries) {
    const key = bucketKey(row.bucket);
    const current = buckets.get(key) ?? { bucket: key, calls: 0, appointments: 0, messages: 0 };
    current.messages = Number(row.count);
    buckets.set(key, current);
  }

  return {
    periodDays: Math.max(1, Math.round((input.to.getTime() - input.from.getTime()) / 86_400_000)),
    from: input.from,
    to: input.to,
    granularity: input.granularity,
    timeZone,
    calls: { current: Number(callTotals?.current ?? 0), previous: Number(callTotals?.previous ?? 0) },
    appointments: { current: Number(appointmentTotals?.current ?? 0), previous: Number(appointmentTotals?.previous ?? 0) },
    messages: { current: Number(messageTotals?.current ?? 0), previous: Number(messageTotals?.previous ?? 0) },
    averageCallDurationSeconds: { current: Number(callTotals?.averageSeconds ?? 0), previous: Number(callTotals?.previousAverageSeconds ?? 0) },
    agentResponseSeconds: { current: currentCount ? Math.round(currentSeconds / currentCount) : 0, previous: previousCount ? Math.round(previousSeconds / previousCount) : 0 },
    series: [...buckets.values()].map((point) => ({ ...point, agentResponseSeconds: (responseBuckets.get(point.bucket) ?? 0) })).sort((left, right) => left.bucket.localeCompare(right.bucket)),
    outcomes: ["completed", "transferred", "live", "missed"].map((outcome) => ({ outcome, count: Number(outcomes.find((row) => row.outcome === outcome)?.count ?? 0) })),
    channels,
    /** Calls and chats per agent in the current period. */
    agents: agentCounts,
    ...results,
  };
}
