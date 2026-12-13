import { and, eq, gt, inArray, or } from "drizzle-orm";

import { appointmentChangeVerifications, appointments, businessNotifications, inOrder, notifications, unansweredQuestions, webCallPhoneChecks, type DatabaseTransaction } from "@lobbystack/db";
import { CANCELLATION_REQUEST, RESCHEDULE_REQUEST } from "@lobbystack/shared";

import type { CallOutcome } from "./callOutcome";
import { CANCELLATION_CONFIRMATION, RESCHEDULE_CONFIRMATION } from "./notifications";
import { selectDashboardAppointments } from "./operatorActivity";

// What the agent did on one call, read from the records each action already
// leaves: the team's bell items for appointments, the call's follow-ups, the
// customer's texts, the call's transfer state and the questions it saved.
// There's no action log, so each line comes from the row its action wrote.

export type CallActionAppointment = Awaited<ReturnType<ReturnType<typeof selectDashboardAppointments>["where"]>>[number];

/** How a transfer ended. `handed_off` means the carrier took the call and nothing says whether anyone answered. */
export type CallTransferResult = "connected" | "handed_off" | "busy" | "failed" | "limit_reached" | "in_progress";

export type CallTextKind = "booking_confirmation" | "cancellation_confirmation" | "reschedule_confirmation";

export type CallAction =
  | { kind: "appointment"; change: "booked" | "moved" | "cancelled"; at: Date | null; serviceName: string | null; startsAt: string | null; appointment: CallActionAppointment | null }
  | { kind: "message"; at: Date; inboxItemId: string; status: string }
  | { kind: "request"; request: "cancel" | "reschedule"; at: Date; inboxItemId: string; status: string; appointment: CallActionAppointment | null }
  | { kind: "text"; text: CallTextKind; at: Date; status: "sent" | "delivered" | "failed"; appointmentId: string | null }
  | { kind: "verification_code"; at: Date; count: number }
  | { kind: "question"; at: Date; questionId: string; question: string; status: string }
  | { kind: "transfer"; at: null; result: CallTransferResult };

type FollowUp = { id: string; request: string | null; status: string; appointmentId: string | null; createdAt: Date };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APPOINTMENT_KEY = /^appointment_(booked|cancelled|moved):([0-9a-f-]{36})(?::\d+)?$/i;
const SENT_TEXT_STATUSES = ["sent", "delivered", "failed"] as const;

export function transferResult(input: { transferState: string | null; disposition: string | null; ended: boolean }): CallTransferResult | null {
  const disposition = input.disposition?.toLowerCase() ?? "";
  switch (input.transferState) {
    case null:
    case "":
      return null;
    case "completed":
      return "connected";
    case "released":
      return "limit_reached";
    case "referred":
      return disposition.includes("transfer_busy") ? "busy" : disposition.includes("transfer_failed") ? "failed" : "handed_off";
    case "failed":
      return disposition.includes("busy") ? "busy" : "failed";
    default:
      return input.ended ? "failed" : "in_progress";
  }
}

function textKind(kind: string): CallTextKind | null {
  if (kind === "booking_confirmation") return "booking_confirmation";
  if (kind === CANCELLATION_CONFIRMATION) return "cancellation_confirmation";
  if (kind.startsWith(`${RESCHEDULE_CONFIRMATION}:`)) return "reschedule_confirmation";
  return null;
}

/** The kind of text an appointment change on this call sends, so a later change by someone else doesn't count. */
function changeTextKind(key: string): string | null {
  const match = key.match(/^appointment_(booked|cancelled|moved):[0-9a-f-]{36}(?::(\d+))?$/i);
  if (!match) return null;
  if (match[1] === "booked") return "booking_confirmation";
  if (match[1] === "cancelled") return CANCELLATION_CONFIRMATION;
  return match[2] ? `${RESCHEDULE_CONFIRMATION}:${match[2]}` : null;
}

/** Oldest first; a transfer has no time of its own and goes last. */
function byTime(a: CallAction, b: CallAction): number {
  if (!a.at) return b.at ? 1 : 0;
  if (!b.at) return -1;
  return a.at.getTime() - b.at.getTime();
}

export async function loadCallActionsInTransaction(tx: DatabaseTransaction, input: {
  businessId: string;
  callId: string;
  outcome: CallOutcome;
  transferState: string | null;
  disposition: string | null;
  ended: boolean;
  followUps: FollowUp[];
}): Promise<CallAction[]> {
  const { businessId, callId } = input;
  const bell = await tx.select({ key: businessNotifications.dedupeKey, params: businessNotifications.params, at: businessNotifications.createdAt })
    .from(businessNotifications)
    .where(and(
      eq(businessNotifications.businessId, businessId),
      inArray(businessNotifications.kind, ["appointment_booked", "appointment_changed"]),
      eq(businessNotifications.href, `/inbox?call=${callId}`),
    ));
  const changes = bell.flatMap((row) => {
    const match = row.key.match(APPOINTMENT_KEY);
    if (!match) return [];
    const change = match[1]!.toLowerCase() as "booked" | "cancelled" | "moved";
    return [{ change, appointmentId: match[2]!, key: row.key, at: row.at, serviceName: typeof row.params.service === "string" ? row.params.service : null, startsAt: typeof row.params.startsAt === "string" ? row.params.startsAt : null }];
  });
  const requestAppointmentIds = input.followUps.flatMap((task) => task.request && task.appointmentId && UUID.test(task.appointmentId) ? [task.appointmentId] : []);
  const appointmentIds = [...new Set([...changes.map((change) => change.appointmentId), ...requestAppointmentIds])];
  const textKinds = changes.flatMap((change) => {
    const kind = changeTextKind(change.key);
    return kind ? [{ appointmentId: change.appointmentId, kind, changedAt: change.at }] : [];
  });

  const [linked, texts, phoneChecks, changeCodes, questions] = await inOrder([
    () => appointmentIds.length ? selectDashboardAppointments(tx).where(and(eq(appointments.businessId, businessId), inArray(appointments.id, appointmentIds))) : Promise.resolve([]),
    () => textKinds.length
      ? tx.select({ kind: notifications.kind, relatedId: notifications.relatedId, status: notifications.status, at: notifications.updatedAt }).from(notifications).where(and(
        eq(notifications.businessId, businessId),
        eq(notifications.channel, "sms"),
        inArray(notifications.status, [...SENT_TEXT_STATUSES]),
        or(...textKinds.map((text) => and(eq(notifications.relatedId, text.appointmentId), eq(notifications.kind, text.kind)))),
      ))
      : Promise.resolve([]),
    // Codes the caller was texted to prove a number on a website call, or to change an appointment.
    () => tx.select({ at: webCallPhoneChecks.createdAt }).from(webCallPhoneChecks).where(and(eq(webCallPhoneChecks.businessId, businessId), eq(webCallPhoneChecks.callId, callId), inArray(webCallPhoneChecks.status, ["sent", "verified", "failed", "expired", "superseded"]))),
    () => tx.select({ at: appointmentChangeVerifications.createdAt, sent: appointmentChangeVerifications.otpSendCount }).from(appointmentChangeVerifications).where(and(eq(appointmentChangeVerifications.businessId, businessId), eq(appointmentChangeVerifications.callId, callId), gt(appointmentChangeVerifications.otpSendCount, 0))),
    () => tx.select({ id: unansweredQuestions.id, question: unansweredQuestions.question, status: unansweredQuestions.status, at: unansweredQuestions.lastAskedAt }).from(unansweredQuestions).where(and(eq(unansweredQuestions.businessId, businessId), eq(unansweredQuestions.lastCallId, callId))),
  ]);
  const appointment = (id: string | null) => (id && linked.find((row) => row.id === id)) || null;

  const actions: CallAction[] = changes.map((change) => ({ kind: "appointment", change: change.change, at: change.at, serviceName: change.serviceName, startsAt: change.startsAt, appointment: appointment(change.appointmentId) }));
  // A booking whose bell item is missing still shows, from the call's outcome.
  if (input.outcome.kind === "booked" && !changes.some((change) => change.change === "booked")) {
    actions.push({ kind: "appointment", change: "booked", at: null, serviceName: input.outcome.serviceName, startsAt: input.outcome.startsAt, appointment: null });
  }
  // One message per call, as Home groups them: the newest stands for its duplicates.
  const message = [...input.followUps].filter((task) => !task.request).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  if (message) actions.push({ kind: "message", at: message.createdAt, inboxItemId: message.id, status: message.status });
  for (const task of input.followUps) {
    if (task.request !== CANCELLATION_REQUEST && task.request !== RESCHEDULE_REQUEST) continue;
    actions.push({ kind: "request", request: task.request === RESCHEDULE_REQUEST ? "reschedule" : "cancel", at: task.createdAt, inboxItemId: task.id, status: task.status, appointment: appointment(task.appointmentId) });
  }
  for (const text of texts) {
    const kind = textKind(text.kind);
    if (!kind) continue;
    // The text is written with its change, so it can carry an earlier time; it shows after the change that sent it.
    const changedAt = textKinds.find((candidate) => candidate.appointmentId === text.relatedId && candidate.kind === text.kind)?.changedAt;
    const at = changedAt && changedAt > text.at ? changedAt : text.at;
    actions.push({ kind: "text", text: kind, at, status: text.status as "sent" | "delivered" | "failed", appointmentId: text.relatedId });
  }
  const codes = phoneChecks.length + changeCodes.reduce((total, row) => total + row.sent, 0);
  const firstCode = [...phoneChecks, ...changeCodes].map((row) => row.at).sort((a, b) => a.getTime() - b.getTime())[0];
  if (codes && firstCode) actions.push({ kind: "verification_code", at: firstCode, count: codes });
  for (const question of questions) actions.push({ kind: "question", at: question.at, questionId: question.id, question: question.question, status: question.status });
  const transfer = transferResult(input);
  if (transfer) actions.push({ kind: "transfer", at: null, result: transfer });
  return actions.sort(byTime);
}
