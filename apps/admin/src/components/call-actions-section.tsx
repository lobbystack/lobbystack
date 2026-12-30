"use client";

import { useState } from "react";
import Link from "next/link";
import { CalendarCheck, CalendarClock, CalendarX, CircleHelp, KeyRound, MessageSquareText, NotebookPen, PhoneForwarded, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { CallInsights } from "@lobbystack/shared";
import type { CallAction, CallTransferResult } from "../../../../packages/domain/src/server/callActions";
import type { CallOutcome } from "../../../../packages/domain/src/server/callOutcome";
import { AppointmentDetailsSheet } from "@/components/appointment-details-sheet";
import { DetailSection } from "@/components/detail-fields";
import { CallInsightsSkeleton, HiddenTextSkeleton } from "@/components/loading-skeletons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { Status, type StatusVariant } from "@/components/ui/status";
import { formatCallOutcomeSummary } from "@/lib/call-outcome";
import { getContactDisplayName } from "@/lib/contact-display";
import { formatDateTime } from "@/lib/locale";
import { CALL_SENTIMENT_VARIANTS } from "@/lib/status-variants";

/** What the call page's API sends: dates as strings. */
type Serialized<T> = T extends Date ? string : T extends Array<infer U> ? Array<Serialized<U>> : T extends object ? { [K in keyof T]: Serialized<T[K]> } : T;
export type CallActionView = Serialized<CallAction>;
type AppointmentView = NonNullable<Extract<CallActionView, { kind: "appointment" }>["appointment"]>;

const TRANSFER_VARIANTS: Record<CallTransferResult, StatusVariant> = { connected: "success", handed_off: "info", busy: "warning", failed: "danger", limit_reached: "warning", in_progress: "neutral" };
const TEXT_VARIANTS: Record<"sent" | "delivered" | "failed", StatusVariant> = { sent: "neutral", delivered: "success", failed: "danger" };

/** What the call came to, its summary sentence, and structured insights when available. */
export function CallOutcomeSection({ outcome, summary, insights = null }: { outcome: CallOutcome; summary: string | null; insights?: CallInsights | null }) {
  const { i18n, t } = useTranslation("calls");
  return (
    <DetailSection title={t("detail.details.outcomeTitle")}>
      <div className="flex flex-col gap-1" data-slot="call-outcome">
        <p className="type-body ph-mask">{formatCallOutcomeSummary(outcome, i18n.language, t)}</p>
        {summary ? <p className="type-body-muted ph-mask">{summary}</p> : null}
      </div>
      {insights ? (
        <div className="flex flex-col gap-4" data-slot="call-insights">
          <div className="flex flex-wrap items-center gap-2">
            <Badge data-slot="call-intent" variant="secondary">{t(`detail.insights.intent.${insights.intent}`)}</Badge>
            <Status variant={CALL_SENTIMENT_VARIANTS[insights.sentimentEnd]}>{t(`detail.insights.sentiment.${insights.sentimentStart}_${insights.sentimentEnd}`)}</Status>
          </div>
          {insights.keyFacts.length ? (
            <div className="flex flex-col gap-1.5" data-slot="call-key-facts">
              <h4 className="type-meta">{t("detail.insights.keyFactsTitle")}</h4>
              <ul className="flex list-disc flex-col gap-1 pl-4">
                {insights.keyFacts.map((fact, index) => (
                  <li className="type-body ph-mask" key={index}>{fact}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {insights.nextSteps.length ? (
            <div className="flex flex-col gap-1.5" data-slot="call-next-steps">
              <h4 className="type-meta">{t("detail.insights.nextStepsTitle")}</h4>
              <ul className="flex list-disc flex-col gap-1 pl-4">
                {insights.nextSteps.map((step, index) => (
                  <li className="type-body ph-mask" key={index}>{step}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </DetailSection>
  );
}

function ActionRow({ icon: Icon, label, detail, maskDetail, children }: { icon: LucideIcon; label: string; detail?: string | null; maskDetail?: boolean; children?: React.ReactNode }) {
  return (
    <li className="flex items-start gap-3" data-slot="call-action">
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="type-body">{label}</span>
        {detail ? <span className={maskDetail ? "type-meta ph-mask break-words" : "type-meta"}>{detail}</span> : null}
      </div>
      {children ? <div className="flex shrink-0 items-center gap-2">{children}</div> : null}
    </li>
  );
}

/** One line per thing the agent did on the call, each opening its record where it has one. */
export function CallActionsSection({ actions }: { actions: CallActionView[] }) {
  const { i18n, t } = useTranslation("calls");
  const [open, setOpen] = useState<AppointmentView | null>(null);
  // Mounted on the first open, so a call nobody opens an appointment from doesn't load the sheet; it then stays to slide away.
  const [sheetMounted, setSheetMounted] = useState(false);
  const when = (value: string | null) => value ? formatDateTime(value, i18n.language, { dateStyle: "medium", timeStyle: "short" }) : null;
  const service = (name: string | null | undefined) => name ?? t("outcome.genericService");
  const viewAppointment = (appointment: AppointmentView | null) => appointment
    ? <Button onClick={() => { setSheetMounted(true); setOpen(appointment); }} size="sm" variant="outline">{t("detail.actions.viewAppointment")}</Button>
    : null;

  const row = (action: CallActionView, index: number) => {
    switch (action.kind) {
      case "appointment": {
        const icon = action.change === "booked" ? CalendarCheck : action.change === "moved" ? CalendarClock : CalendarX;
        return <ActionRow detail={when(action.startsAt)} icon={icon} key={index} label={t(`detail.actions.appointment.${action.change}`, { service: service(action.serviceName ?? action.appointment?.serviceName) })}>{viewAppointment(action.appointment)}</ActionRow>;
      }
      case "message":
        return <ActionRow icon={NotebookPen} key={index} label={t("detail.actions.message")}><Status variant={action.status === "open" ? "info" : "neutral"}>{t(`detail.actions.followUpStatus.${action.status === "open" ? "open" : "done"}`)}</Status></ActionRow>;
      case "request":
        return <ActionRow detail={action.appointment ? `${action.appointment.serviceName}, ${when(action.appointment.startsAt)}` : null} icon={action.request === "reschedule" ? CalendarClock : CalendarX} key={index} label={t(`detail.actions.request.${action.request}`)}>{viewAppointment(action.appointment)}</ActionRow>;
      case "text":
        return <ActionRow icon={MessageSquareText} key={index} label={t(`detail.actions.text.${action.text}`)}><Status variant={TEXT_VARIANTS[action.status]}>{t(`detail.actions.textStatus.${action.status}`)}</Status></ActionRow>;
      case "verification_code":
        return <ActionRow icon={KeyRound} key={index} label={t("detail.actions.verificationCode", { count: action.count })} />;
      case "question":
        return <ActionRow detail={action.question} icon={CircleHelp} key={index} label={t("detail.actions.question")} maskDetail>{action.status === "open"
          ? <Button nativeButton={false} render={<Link href="/business/knowledge" />} role="link" size="sm" variant="outline">{t("detail.actions.answerQuestion")}</Button>
          : <Status variant={action.status === "answered" ? "success" : "neutral"}>{t(`detail.actions.questionStatus.${action.status === "answered" ? "answered" : "dismissed"}`)}</Status>}</ActionRow>;
      case "transfer":
        return <ActionRow icon={PhoneForwarded} key={index} label={t("detail.actions.transfer")}><Status variant={TRANSFER_VARIANTS[action.result]}>{t(`detail.actions.transferResult.${action.result}`)}</Status></ActionRow>;
    }
  };

  return (
    <DetailSection className="border-t border-border" title={t("detail.actions.title")}>
      {actions.length ? <ul className="flex flex-col gap-4">{actions.map(row)}</ul> : <EmptyState title={t("detail.actions.empty")} />}
      {sheetMounted ? <AppointmentDetailsSheet
        appointment={open ?? undefined}
        contactName={open ? getContactDisplayName({ name: open.contactName, phone: open.contactPhone, email: open.contactEmail, channels: [open.sourceChannel] }, i18n.language, t) : ""}
        onOpenChange={(next) => { if (!next) setOpen(null); }}
      /> : null}
    </DetailSection>
  );
}

/** The outcome, insights, and actions sections while the call loads, holding their real titles. */
export function CallActionsSkeleton({ t }: { t: (key: string) => string }) {
  return (
    <>
      <section className="flex flex-col gap-4 px-4 py-4">
        <HiddenTextSkeleton className="type-card-title">{t("detail.details.outcomeTitle")}</HiddenTextSkeleton>
        <Skeleton className="h-4 w-3/4" />
        <CallInsightsSkeleton labels={{ keyFactsTitle: t("detail.insights.keyFactsTitle"), nextStepsTitle: t("detail.insights.nextStepsTitle") }} />
      </section>
      <section className="flex flex-col gap-4 border-t border-border px-4 py-4">
        <HiddenTextSkeleton className="type-card-title">{t("detail.actions.title")}</HiddenTextSkeleton>
        <div className="flex items-center gap-3"><Skeleton className="size-4" /><Skeleton className="h-4 w-1/2" /></div>
      </section>
    </>
  );
}
