import { and, asc, eq, gt, isNotNull, isNull, lt, sql } from "drizzle-orm";

import { billingUsageEvents, calls, contacts, enqueueOutbox, phoneNumbers, transcripts, withBusinessTransaction, type NewOutboxMessage } from "@lobbystack/db";
import { LIVE_MODEL, MAX_PHONE_CALL_MS } from "@lobbystack/shared";

import { reserveOutboundCallAttempt } from "./billing";
import type { DomainContext } from "./context";
import { recordProspectDemoCallOutcome } from "./demos";
import { releaseCallTexts } from "./notifications";
import { transferNumberRefusal } from "./numberTrials";
import { extendPhoneReservationInTransaction } from "./usage";
import { completeCall, hasRecentTransferForContactInTransaction, setTransferState, startCall, upsertTranscript } from "./voice";
import { boundedReconciledVoiceSeconds } from "./voiceRecovery";

// Phone calls answered by GPT-Live over OpenAI SIP. OpenAI hosts the audio; we
// keep the same call records, billing and transcripts as the Twilio media path.

export const LIVE_CALL_PROVIDER = "openai_live";

const LEGACY_LIVE_MODEL = "gpt-live-1";
// Keep the rate in effect for each session's model, billed per second.
const LIVE_PRICING = new Map([
  [LEGACY_LIVE_MODEL, { usdPerMinute: 0.05, version: "gpt-live-1-2026-07", effectiveDate: "2026-07-08" }],
  ["gpt-live-1.1", { usdPerMinute: 0.05, version: "gpt-live-1.1-2026-11", effectiveDate: "2026-11-22" }],
]);

/** Why a live call ended, mapped to the dispositions billing already knows. */
export type LiveCallEnd =
  | "caller_finished"
  | "caller_hung_up"
  | "spam"
  | "abuse"
  | "silence_timeout"
  | "duration_limit"
  | "transferred"
  | "connection_lost"
  | "session_expired"
  | "content_blocked"
  | "blocked_contact"
  | "setup_failed"
  | "service_restart";

const DISPOSITIONS: Record<LiveCallEnd, string> = {
  caller_finished: "caller_finished",
  caller_hung_up: "caller_hung_up",
  spam: "spam_ended",
  abuse: "abuse_ended",
  silence_timeout: "silence_timeout",
  duration_limit: "duration_limit",
  transferred: "transferred",
  connection_lost: "connection_lost",
  session_expired: "session_expired",
  content_blocked: "content_blocked",
  blocked_contact: "blocked_contact",
  setup_failed: "setup_failed",
  // Billed like any call: the caller talked until the deploy ended it.
  service_restart: "service_restart",
};

/**
 * Creates the call record and reserves voice minutes before the call is
 * accepted. Throws a 402 `voice_limit_reached` error when the plan is out of
 * minutes. `blocked` means the operator blocked this caller. `maxDurationMs` is
 * how long the call may run on what it reserved so far, and undefined when the
 * plan is unlimited: one slice at first, which the worker tops up with
 * extendLiveCallReservation, and the current total on a retried delivery.
 * `agentId` is the agent to answer as, from the dialled number or, on a retried
 * delivery, from the call's first delivery. Omit `from` when the caller
 * withheld their number.
 */
export async function startLivePhoneCall(context: DomainContext, input: { businessId: string; sessionId: string; from?: string | undefined; to: string; carrierCallId?: string | undefined; sipCallId?: string | undefined; transferReturnedHint?: boolean | undefined }) {
  const call = await startCall(context, {
    ...(input.carrierCallId ? { carrierCallId: input.carrierCallId } : {}),
    ...(input.sipCallId ? { sipCallId: input.sipCallId } : {}),
    businessId: input.businessId,
    provider: LIVE_CALL_PROVIDER,
    providerCallId: input.sessionId,
    from: input.from,
    to: input.to,
    transport: "voice",
    gatewaySessionId: input.sessionId,
    liveModel: LIVE_MODEL,
  });
  const maxDurationMs = call.reservedSeconds === undefined ? undefined : Math.min(MAX_PHONE_CALL_MS, Math.floor(call.reservedSeconds * 1_000));
  return { callId: call.callId, conversationId: call.conversationId, agentId: call.agentId, blocked: call.blocked, duplicate: call.duplicate, transferReturned: Boolean(input.transferReturnedHint || call.recentTransfer), maxDurationMs };
}

/** Saves the model when OpenAI first accepts a previously reserved SIP call. */
export async function recordAcceptedLivePhoneModel(context: DomainContext, input: { businessId: string; callId: string; model: string }) {
  await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    await tx.update(calls).set({ liveModel: input.model }).where(and(
      eq(calls.id, input.callId),
      eq(calls.businessId, input.businessId),
      eq(calls.provider, LIVE_CALL_PROVIDER),
      eq(calls.transport, "voice"),
      isNull(calls.endedAt),
      sql`${calls.liveModel} is distinct from ${input.model}`,
    ));
  });
}

/**
 * Grows a phone call's minute reservation by up to one slice while it runs.
 * Returns the seconds granted, 0 when the plan has nothing left, the call
 * already holds MAX_PHONE_CALL_MS, it ended, or it has no reservation.
 */
export async function extendLiveCallReservation(context: DomainContext, input: { businessId: string; callId: string }): Promise<number> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => await extendPhoneReservationInTransaction(tx, input));
}

/**
 * Records a browser call (dashboard test call, website widget, prospect demo)
 * and reserves minutes for it, capped by what the plan has left. Throws a 402
 * `voice_limit_reached` error when nothing is left. `maxDurationMs` in the
 * result is how long the call may run.
 */
export async function startLiveWebCall(
  context: DomainContext,
  input: { businessId: string; sessionId: string; widgetId: string; billable: boolean; limitCallsAtOnce?: boolean; notifyCallsAtLimit?: boolean; maxDurationMs?: number; sessionPurpose?: string; prospectDemoId?: string; originUrl?: string; userAgent?: string; agentId?: string },
) {
  const call = await startCall(context, {
    businessId: input.businessId,
    provider: LIVE_CALL_PROVIDER,
    providerCallId: input.sessionId,
    from: "web",
    to: "web",
    transport: "web_voice",
    gatewaySessionId: input.sessionId,
    liveModel: LIVE_MODEL,
    widgetId: input.widgetId,
    billable: input.billable,
    ...(input.limitCallsAtOnce !== undefined ? { limitCallsAtOnce: input.limitCallsAtOnce } : {}),
    ...(input.notifyCallsAtLimit !== undefined ? { notifyCallsAtLimit: input.notifyCallsAtLimit } : {}),
    ...(input.maxDurationMs !== undefined ? { maxDurationMs: input.maxDurationMs } : {}),
    ...(input.sessionPurpose ? { sessionPurpose: input.sessionPurpose } : {}),
    ...(input.prospectDemoId ? { prospectDemoId: input.prospectDemoId } : {}),
    ...(input.originUrl ? { originUrl: input.originUrl } : {}),
    ...(input.userAgent ? { userAgent: input.userAgent } : {}),
    ...(input.agentId ? { agentId: input.agentId } : {}),
  });
  return { callId: call.callId, conversationId: call.conversationId, agentId: call.agentId, maxDurationMs: call.webCallMaxDurationMs };
}

/** Marks when audio started flowing; test-call progress counts only calls that connected. */
export async function markLiveCallMediaStarted(context: DomainContext, input: { businessId: string; callId: string; at?: Date }) {
  await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    await tx.update(calls).set({ mediaStartedAt: input.at ?? new Date(), updatedAt: new Date() }).where(and(eq(calls.id, input.callId), eq(calls.businessId, input.businessId), isNull(calls.mediaStartedAt)));
  });
}

/** Saves one finished turn of the conversation. */
export async function saveLiveCallTurn(context: DomainContext, input: { businessId: string; callId: string; sequence: number; speaker: "caller" | "assistant"; text: string; startedAt?: Date; endedAt?: Date; interrupted?: boolean }) {
  const text = input.text.trim();
  if (!text) return;
  await upsertTranscript(context, {
    businessId: input.businessId,
    callId: input.callId,
    sequence: input.sequence,
    speaker: input.speaker,
    text,
    final: true,
    ...(input.startedAt ? { startedAt: input.startedAt } : {}),
    ...(input.endedAt ? { endedAt: input.endedAt } : {}),
    ...(input.interrupted ? { interrupted: true } : {}),
  });
}

/**
 * Reserves a transfer attempt before the call is referred. Returns false when
 * the plan has no attempts left, or for a number the transfer rules refuse
 * (transferNumberRefusal), such as one saved before a rule or a trial began,
 * so the agent can take a message instead.
 */
export async function prepareLiveCallTransfer(context: DomainContext, input: { businessId: string; callId: string; destination: string }): Promise<boolean> {
  // The last check before a number is dialed, whoever chose it.
  if (await transferNumberRefusal(context, { businessId: input.businessId, phone: input.destination })) return false;
  // Don't re-transfer a caller who just bounced back from an earlier transfer.
  const recentTransfer = await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [current] = await tx.select({ contactId: calls.contactId, phone: contacts.phone })
      .from(calls)
      .leftJoin(contacts, eq(contacts.id, calls.contactId))
      .where(and(eq(calls.id, input.callId), eq(calls.businessId, input.businessId)))
      .limit(1);
    if (!current?.contactId || !current.phone) return false;
    return await hasRecentTransferForContactInTransaction(tx, { businessId: input.businessId, contactId: current.contactId, excludeCallId: input.callId, includeCompleted: true });
  });
  if (recentTransfer) return false;
  await setTransferState(context, { businessId: input.businessId, callId: input.callId, transferState: "requested" });
  const reservation = await reserveOutboundCallAttempt(context, { businessId: input.businessId, sourceKey: `outbound_call:${input.callId}` });
  await setTransferState(context, { businessId: input.businessId, callId: input.callId, transferState: reservation.allowed ? "preparing" : "released" });
  return reservation.allowed;
}

/**
 * How long a transferred call may run. A REFER hands the caller to a carrier
 * leg that no TwiML or session timer limits, so a worker job ends that leg
 * this long after the transfer. See docs/voice/runtime.md.
 */
export const TRANSFERRED_CALL_MAX_MS = 30 * 60_000;

/**
 * Records a transfer's progress. `referred` means OpenAI accepted the REFER,
 * not that anyone answered: only `completed` says the destination picked up.
 * Either one queues the job that ends the transferred leg after
 * TRANSFERRED_CALL_MAX_MS, once per call, for calls that know their carrier call.
 */
export async function recordLiveCallTransferResult(context: DomainContext, input: { businessId: string; callId: string; state: "referred" | "completed" | "failed" }) {
  await setTransferState(context, { businessId: input.businessId, callId: input.callId, transferState: input.state });
  if (input.state === "failed") return;
  await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [call] = await tx.select({ carrierCallId: calls.carrierCallId }).from(calls).where(and(eq(calls.id, input.callId), eq(calls.businessId, input.businessId))).limit(1);
    if (!call?.carrierCallId) return;
    await enqueueOutbox(tx, transferCapJob({ businessId: input.businessId, callId: input.callId, availableAt: new Date(Date.now() + TRANSFERRED_CALL_MAX_MS) }));
  });
}

/** The outbox job that ends a call's transferred carrier legs. One per call; the job waits for a leg that started later. */
export function transferCapJob(input: { businessId: string; callId: string; availableAt: Date }): NewOutboxMessage {
  return {
    topic: "call.capTransfer",
    businessId: input.businessId,
    aggregateType: "call",
    aggregateId: input.callId,
    dedupeKey: `call:${input.callId}:transfer-cap`,
    payload: { callId: input.callId },
    availableAt: input.availableAt,
  };
}

/**
 * What the transfer cap job needs to find a call's transferred legs: the
 * carrier, the carrier's id for the call, and the carrier ids of the
 * business's own numbers, so a leg on any other number is never touched.
 * Null for a call without a carrier call id.
 */
export async function loadTransferredCall(context: DomainContext, input: { businessId: string; callId: string }): Promise<{ carrier: string; carrierCallId: string; providerPhoneIds: string[] } | null> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [call] = await tx.select({ carrier: calls.carrier, carrierCallId: calls.carrierCallId }).from(calls).where(and(eq(calls.id, input.callId), eq(calls.businessId, input.businessId), eq(calls.provider, LIVE_CALL_PROVIDER), eq(calls.transport, "voice"))).limit(1);
    if (!call?.carrierCallId) return null;
    const carrier = call.carrier ?? "twilio";
    // Released numbers too: the call came in on the number the business held then.
    const numbers = await tx.select({ providerPhoneId: phoneNumbers.providerPhoneId }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, input.businessId), eq(phoneNumbers.carrier, carrier), isNotNull(phoneNumbers.providerPhoneId)));
    return { carrier, carrierCallId: call.carrierCallId, providerPhoneIds: numbers.flatMap((number) => number.providerPhoneId ? [number.providerPhoneId] : []) };
  });
}

/** Blocks the caller after an abusive call so the next call is hung up. A caller without a number can't be blocked. */
export async function blockLiveCaller(context: DomainContext, input: { businessId: string; callId: string }) {
  await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const call = (await tx.select({ contactId: calls.contactId }).from(calls).where(and(eq(calls.id, input.callId), eq(calls.businessId, input.businessId))).limit(1))[0];
    if (!call?.contactId) return;
    await tx.update(contacts).set({ operatorBlockedAt: new Date(), updatedAt: new Date() }).where(and(eq(contacts.id, call.contactId), eq(contacts.businessId, input.businessId), isNotNull(contacts.phone)));
  });
}

// OpenAI finalizes the stored recording shortly after the session closes, so
// the copy first waits 5 seconds, then waits twice as long after each "not
// ready yet": 5 + 10 + 20 + 40 + 80 + 160 seconds, about 5 minutes in all.
export const LIVE_RECORDING_ATTEMPTS = 6;
const LIVE_RECORDING_FIRST_DELAY_MS = 5_000;

/** The outbox job that copies OpenAI's stored recording of a call into our storage. */
export function liveCallRecordingJob(input: { businessId: string; callId: string; sessionId: string; attempt: number }): NewOutboxMessage {
  return {
    topic: "call.saveRecording",
    businessId: input.businessId,
    aggregateType: "call",
    aggregateId: input.callId,
    dedupeKey: `call:${input.callId}:recording:${input.attempt}`,
    payload: { callId: input.callId, sessionId: input.sessionId, attempt: input.attempt },
    availableAt: new Date(Date.now() + LIVE_RECORDING_FIRST_DELAY_MS * 2 ** (input.attempt - 1)),
  };
}

/** Tries the recording copy again later, when OpenAI hasn't finished the recording yet. */
export async function retryLiveCallRecording(context: DomainContext, input: { businessId: string; callId: string; sessionId: string; attempt: number }) {
  await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    await enqueueOutbox(tx, liveCallRecordingJob(input));
  });
}

/** Whether the call already has a recording, so a repeated copy job stops. */
export async function liveCallHasRecording(context: DomainContext, input: { businessId: string; callId: string }): Promise<boolean> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [call] = await tx.select({ recordingObjectId: calls.recordingObjectId }).from(calls).where(and(eq(calls.id, input.callId), eq(calls.businessId, input.businessId))).limit(1);
    return Boolean(call?.recordingObjectId);
  });
}

/**
 * Finalizes the call once: status, duration, billable minutes (calls under 10
 * seconds and spam aren't billed) and the GPT-Live cost. `seconds` is what
 * OpenAI bills, which can include a minimum. `measuredSeconds` is how long the
 * call ran; the short-call exemption uses the shorter of the two, so an
 * abandoned call isn't charged OpenAI's minimum. The write that finalizes the
 * call also records the GPT-Live cost and queues Twilio's price and, with
 * `recording`, the copy of OpenAI's stored recording, so a repeated finish
 * writes none of them twice and a retry after a failure loses none of them.
 */
export async function finishLiveCall(context: DomainContext, input: { businessId: string; callId: string; seconds: number; measuredSeconds?: number; end: LiveCallEnd; endedAt?: Date; channel?: "voice" | "web_voice"; recording?: { sessionId: string }; confirmedModel?: string }) {
  const seconds = Math.max(0, input.seconds);
  const channel = input.channel ?? "voice";
  const status = input.end === "transferred" ? "transferred" : input.end === "blocked_contact" ? "blocked" : "completed";
  const outbox: NewOutboxMessage[] = [];
  if (input.recording) outbox.push(liveCallRecordingJob({ businessId: input.businessId, callId: input.callId, sessionId: input.recording.sessionId, attempt: 1 }));
  // Twilio bills the SIP leg separately. Ask the worker to find that call and
  // record Twilio's price, the way the Media Streams path did.
  if (seconds > 0 && channel === "voice") outbox.push({ topic: "call.syncPrice", businessId: input.businessId, aggregateType: "call", aggregateId: input.callId, dedupeKey: `call:${input.callId}:live-price`, payload: { callId: input.callId, providerCallStatus: "completed" } });
  const completed = await completeCall(context, {
    businessId: input.businessId,
    callId: input.callId,
    status,
    endedAt: (input.endedAt ?? new Date()).toISOString(),
    disposition: DISPOSITIONS[input.end],
    providerDurationSeconds: Math.ceil(seconds),
    mediaDurationSeconds: Math.max(0, input.measuredSeconds ?? seconds),
    outbox,
    ...(channel === "voice" && input.confirmedModel && input.confirmedModel.length <= 128 ? { fallbackLiveModel: input.confirmedModel } : {}),
    ...(seconds > 0 ? {
      buildCostEvent: (liveModel: string | null) => {
        const model = liveModel ?? LEGACY_LIVE_MODEL;
        const pricing = LIVE_PRICING.get(model);
        return {
          businessId: input.businessId,
          eventKey: `voice_ai:live_session:${input.callId}`,
          eventKind: "voice_ai",
          channel,
          quantity: seconds,
          quantityUnit: "second",
          provider: "openai",
          model,
          operation: "live_session",
          ...(pricing ? {
            costUsd: (seconds / 60) * pricing.usdPerMinute,
            pricingVersion: pricing.version,
            pricingSource: `https://developers.openai.com/api/docs/models/${model}`,
            pricingEffectiveDate: pricing.effectiveDate,
            pricingRates: { usdPerMinute: pricing.usdPerMinute },
          } : {}),
          callId: input.callId,
        };
      },
    } : { providerCostUsd: 0 }),
  });
  // Texts held during the call go out now, after every answer the caller gave.
  await releaseCallTexts(context, { businessId: input.businessId, callId: input.callId });
  if (!completed) return completed;
  // No-op unless the call belongs to a prospect demo.
  await recordProspectDemoCallOutcome(context, { businessId: input.businessId, callId: input.callId, status, disposition: DISPOSITIONS[input.end], providerDurationSeconds: Math.ceil(seconds) });
  return completed;
}

/** An open GPT-Live call, with what a worker needs to take it over after its owner died. */
export type OpenLiveCall = {
  businessId: string;
  callId: string;
  sessionId: string;
  channel: "voice" | "web_voice";
  conversationId?: string;
  /** The agent the call answers as. Absent on a call from before calls recorded one, which the default agent answers. */
  agentId?: string;
  /** Only a real `+` number; a withheld caller ID or a browser has none. */
  callerPhone?: string;
  /** Prospect demos only answer questions and take messages, as when the admin attached. */
  intakeOnly: boolean;
  startedAt: Date;
  /**
   * How long the call may run in all: its minute reservation, at most
   * MAX_PHONE_CALL_MS. A phone call's reservation grows while it runs, so
   * this is the total when the call was listed.
   */
  reservedSeconds: number;
  /** A phone call whose reservation the worker tops up. Not on an unlimited plan, nor for a browser call, which reserves its whole length up front. */
  slicedReservation: boolean;
  /** The latest sign the call was running: its last saved turn, its media start, or its start. */
  lastActivityAt: Date;
  /** The highest transcript sequence saved, so a new owner numbers its turns after it. */
  lastSequence: number;
};

// No call runs longer than MAX_PHONE_CALL_MS, so an open call older than this
// was left behind before recovery existed. Recovery leaves those to the
// operator tooling in voiceRecovery.ts, so they aren't billed in this period.
const OPEN_LIVE_CALL_MAX_AGE_MS = 2 * 60 * 60_000;

// The highest transcript sequence a call has saved.
const lastSequenceOf = (callId: typeof calls.id | string) => sql<number>`coalesce((select max(${transcripts.sequence}) from ${transcripts} where ${transcripts.callId} = ${callId}), 0)`.mapWith(Number);

/** The businesses with a call `listOpenLiveCalls` would return, across all tenants. */
export async function listBusinessesWithOpenLiveCalls(context: DomainContext, input: { startedBefore: Date }): Promise<string[]> {
  const result = await withBusinessTransaction(context.db, { actorType: "worker" }, async (tx) => await tx.execute<{ business_id: string }>(sql`select app.list_open_live_call_businesses(${new Date(Date.now() - OPEN_LIVE_CALL_MAX_AGE_MS).toISOString()}::timestamptz, ${input.startedBefore.toISOString()}::timestamptz) as business_id`));
  return result.rows.map((row) => row.business_id);
}

/**
 * GPT-Live calls, phone and browser, that started before `startedBefore`,
 * within the last two hours, and haven't ended.
 */
export async function listOpenLiveCalls(context: DomainContext, input: { businessId: string; startedBefore: Date; limit?: number }): Promise<OpenLiveCall[]> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const rows = await tx.select({
      callId: calls.id,
      sessionId: calls.providerCallId,
      transport: calls.transport,
      conversationId: calls.conversationId,
      agentId: calls.agentId,
      callerPhone: contacts.phone,
      sessionPurpose: calls.sessionPurpose,
      prospectDemoId: calls.prospectDemoId,
      startedAt: calls.startedAt,
      webCallMaxDurationMs: calls.webCallMaxDurationMs,
      // A phone call's reservation; none on an unlimited plan.
      reservedSeconds: sql<number | null>`(select ${billingUsageEvents.quantity} from ${billingUsageEvents} where ${billingUsageEvents.businessId} = ${calls.businessId} and ${billingUsageEvents.sourceKey} = 'voice:' || ${calls.id})`.mapWith(Number),
      lastActivityAt: sql<Date>`greatest(${calls.startedAt}, ${calls.mediaStartedAt}, (select max(${transcripts.updatedAt}) from ${transcripts} where ${transcripts.callId} = ${calls.id}))`.mapWith(calls.startedAt),
      lastSequence: lastSequenceOf(calls.id),
    }).from(calls).leftJoin(contacts, eq(contacts.id, calls.contactId)).where(and(
      eq(calls.businessId, input.businessId),
      eq(calls.provider, LIVE_CALL_PROVIDER),
      isNull(calls.endedAt),
      lt(calls.startedAt, input.startedBefore),
      gt(calls.startedAt, new Date(Date.now() - OPEN_LIVE_CALL_MAX_AGE_MS)),
    )).orderBy(asc(calls.startedAt)).limit(input.limit ?? 50);
    return rows.map((row): OpenLiveCall => {
      const channel = row.transport === "web_voice" ? "web_voice" : "voice";
      const reservedMs = channel === "web_voice" ? row.webCallMaxDurationMs ?? MAX_PHONE_CALL_MS : row.reservedSeconds === null ? MAX_PHONE_CALL_MS : row.reservedSeconds * 1_000;
      return {
        businessId: input.businessId,
        callId: row.callId,
        sessionId: row.sessionId,
        channel,
        ...(row.conversationId ? { conversationId: row.conversationId } : {}),
        ...(row.agentId ? { agentId: row.agentId } : {}),
        ...(row.callerPhone?.startsWith("+") ? { callerPhone: row.callerPhone } : {}),
        intakeOnly: row.sessionPurpose === "prospect_demo" || row.prospectDemoId !== null,
        startedAt: row.startedAt,
        reservedSeconds: Math.min(reservedMs, MAX_PHONE_CALL_MS) / 1_000,
        slicedReservation: channel === "voice" && row.reservedSeconds !== null,
        lastActivityAt: row.lastActivityAt,
        lastSequence: row.lastSequence,
      };
    });
  });
}

/**
 * The highest transcript sequence a call has saved, 0 when none, so a worker
 * re-attaching to a call in progress numbers its turns after it.
 */
export async function lastLiveCallSequence(context: DomainContext, input: { businessId: string; callId: string }): Promise<number> {
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    const [row] = await tx.select({ lastSequence: lastSequenceOf(input.callId) }).from(calls).where(and(eq(calls.id, input.callId), eq(calls.businessId, input.businessId)));
    return row?.lastSequence ?? 0;
  });
}

/**
 * The best known length of a call nobody can measure any more: from its start
 * to its latest sign of activity, never more than it reserved.
 */
export function orphanedLiveCallSeconds(call: Pick<OpenLiveCall, "startedAt" | "lastActivityAt" | "reservedSeconds">): number {
  const evidenceSeconds = Math.max(0, (call.lastActivityAt.getTime() - call.startedAt.getTime()) / 1_000);
  return boundedReconciledVoiceSeconds({ reservedSeconds: call.reservedSeconds, mediaDurationSeconds: evidenceSeconds }) ?? 0;
}
