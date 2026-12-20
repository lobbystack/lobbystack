"use client";

import { useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  Calendar,
  CheckCircle2,
  Copy,
  Ellipsis,
  Info,
  MessageSquare,
  Pencil,
  Phone,
  ShieldBan,
  ShieldCheck,
  Trash2,
  User,
} from "lucide-react";
import { errorCode } from "@lobbystack/shared";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";

import { ConfirmActionDialog } from "@/components/confirm-action-dialog";
import { ContactPasscodeSection, type ContactPasscodeStatus } from "@/components/contact-passcode-section";
import { CONTACT_CHANNEL_ICONS, ContactChannelIcons } from "@/components/contact-channel-icons";
import { BackLink, DetailSection, MetadataField, truncateId, useCopiedField } from "@/components/detail-fields";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Separator } from "@/components/ui/separator";
import { HiddenTextSkeleton } from "@/components/loading-skeletons";
import { Skeleton } from "@/components/ui/skeleton";
import { Surface } from "@/components/ui/surface";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { useActiveBusiness } from "@/hooks/use-active-business";
import { formatDuration } from "@/lib/duration";
import { formatDateTime, intlLocale, formatRelativeTime } from "@/lib/locale";
import { requestJson } from "@/lib/request-json";
import { getChannelLabel, getContactChannels, getContactDisplayName, hasDisplayablePhone, normalizeChannel } from "@/lib/contact-display";
import { formatPhoneNumberDisplay } from "@/lib/phone";
import { EditContactDialog, type EditableContactAddress } from "@/components/edit-contact-dialog";
import { Status } from "@/components/ui/status";
import { appointmentStatusVariant, callOutcomeVariant, CONTACT_STATUS_VARIANTS } from "@/lib/status-variants";

type Detail = {
  contact: {
    id: string;
    legacyConvexId: string | null;
    name: string | null;
    phone: string | null;
    email: string | null;
    timezone: string | null;
    preferredLocale: string | null;
    smsConsentStatus: string | null;
    smsConsentUpdatedAt: string | null;
    smsConsentSource: string | null;
    operatorBlockedAt: string | null;
    createdAt: string;
  } | null;
  /** Stored channel values the contact used; older API responses omit it. */
  channels?: string[];
  /** The contact's postal address; older API responses omit it. */
  address?: EditableContactAddress | null;
  /** The contact's keypad PIN for appointment changes; older API responses omit it. */
  passcode?: ContactPasscodeStatus;
  calls: Array<{ id: string; status: string; disposition: string | null; transport: string; startedAt: string; endedAt: string | null; providerDurationSeconds: number | null }>;
  messages: Array<{ id: string; conversationId: string; direction: string; channel: string; body: string; status: string; createdAt: string }>;
  appointments: Array<{ id: string; startsAt: string; endsAt: string; timezone: string; status: string; sourceChannel: string; calendarSyncState: string; serviceName: string; staffName: string }>;
  activityCounts: { calls: number; messages: number; appointments: number; conversations: number };
};

/** The address on separate lines: street lines, then city, region and postal code, then the country's name. */
function formatAddress(address: EditableContactAddress, locale: string): string {
  const place = [[address.city, address.region].filter(Boolean).join(", "), address.postalCode].filter(Boolean).join(" ");
  const country = address.country ? new Intl.DisplayNames([intlLocale(locale)], { type: "region", fallback: "code" }).of(address.country) ?? address.country : null;
  return [...address.lines, place, country].filter(Boolean).join("\n");
}

function dateTime(value: string, locale: string, dateOnly = false): string {
  return formatDateTime(value, locale, dateOnly ? { dateStyle: "medium" } : { dateStyle: "medium", timeStyle: "short" });
}

function resolveCallStatus(status: string, disposition: string | null): "blocked" | "completed" | "failed" | "in_progress" {
  if (status === "started" || status === "in_progress" || status === "open") return "in_progress";
  const value = disposition?.trim().toLowerCase() ?? "";
  if (value.includes("blocked")) return "blocked";
  if (["failed", "busy", "canceled", "cancelled", "no_answer", "missed"].some((part) => value.includes(part))) return "failed";
  return "completed";
}

function humanize(value: string): string {
  return value.trim().replace(/[_:]+/g, " ").replace(/\s+/g, " ").toLowerCase().replace(/^\w/, (character) => character.toUpperCase());
}

function appointmentStatusLabel(status: string, t: ReturnType<typeof useTranslation<"contacts">>["t"]): string {
  const key = status.toLowerCase();
  if (key === "booked") return t("detail.appointments.booked");
  if (key === "confirmed") return t("detail.appointments.confirmed");
  if (key === "completed") return t("detail.appointments.completed");
  if (key === "cancelled" || key === "canceled") return t("detail.appointments.cancelled");
  if (key === "pending") return t("detail.appointments.pending");
  return humanize(status);
}

const calendarSyncStateKeys: Record<string, string> = {
  not_required: "notRequired",
  pending: "pending",
  syncing: "syncing",
  synced: "synced",
  failed: "failed",
  drifted: "drifted",
};

function calendarSyncStateLabel(state: string, t: ReturnType<typeof useTranslation<"contacts">>["t"]): string {
  const key = calendarSyncStateKeys[state.trim().toLowerCase()];
  return key ? t(`detail.appointments.syncStateValues.${key}`) : humanize(state);
}

// Only "subscribed" gets texts. "declined" means the contact was asked and said no.
const smsConsentStatusKeys: Record<string, string> = {
  subscribed: "subscribed",
  declined: "declined",
  opted_out: "optedOut",
};

function smsConsentStatusLabel(status: string, t: ReturnType<typeof useTranslation<"contacts">>["t"]): string {
  const key = smsConsentStatusKeys[status.trim().toLowerCase()];
  return key ? t(`detail.details.smsConsentStatusValues.${key}`) : humanize(status);
}

const CONTACT_TABS = ["activity", "appointments", "details"] as const;

export function LiveContactDetailSurface({ contactId }: { contactId: string }) {
  const { i18n, t } = useTranslation("contacts");
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // ?tab=appointments or ?tab=details; Activity, the default, stays out of the URL.
  const requestedTab = searchParams.get("tab");
  const urlTab = CONTACT_TABS.find((option) => option === requestedTab) ?? "activity";
  // The tab switches at once; the URL follows, and back or forward moves the tab again.
  const [tab, setTab] = useState<string>(urlTab);
  useEffect(() => { setTab(urlTab); }, [urlTab]);
  const selectTab = (next: string) => {
    setTab(next);
    const params = new URLSearchParams(searchParams.toString());
    if (next === "activity") params.delete("tab");
    else params.set("tab", next);
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  };
  const queryClient = useQueryClient();
  const { copiedField, copy } = useCopiedField();
  const [blockDialogOpen, setBlockDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const { businesses, business } = useActiveBusiness();
  const canMutate = business ? ["business_owner", "business_admin"].includes(business.role) : false;
  const detail = useQuery({
    queryKey: ["contact", business?.businessId, contactId],
    queryFn: () => requestJson<Detail>(`/api/contacts/${encodeURIComponent(contactId)}?businessId=${encodeURIComponent(business!.businessId)}`),
    enabled: Boolean(business?.businessId),
  });
  const updateBlock = useMutation({
    mutationFn: (blocked: boolean) => requestJson(`/api/contacts/${encodeURIComponent(contactId)}?businessId=${encodeURIComponent(business!.businessId)}`, { method: "PATCH", body: JSON.stringify({ smsBlocked: blocked }) }),
    onError: () => toast.error(t("table.actions.updateFailed")),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["contact", business?.businessId, contactId] }),
  });
  const remove = useMutation({
    mutationFn: () => requestJson(`/api/contacts/${encodeURIComponent(contactId)}?businessId=${encodeURIComponent(business!.businessId)}`, { method: "DELETE" }),
    onError: (error) => toast.error(errorCode(error) === "contact_has_activity" ? t("table.actions.deleteBlockedHasActivity") : error instanceof Error ? error.message : t("table.actions.deleteFailed")),
    onSuccess: () => router.push("/contacts"),
  });

  if (businesses.isLoading || detail.isLoading) return <DetailSkeleton t={t} />;
  const data = detail.data;
  if (businesses.isError || detail.isError || !data?.contact) {
    return <div className="flex flex-1 flex-col gap-6"><BackLink href="/contacts" label={t("detail.backToList")} /><div className="flex flex-col items-center gap-2 py-16 text-center"><User className="size-8 text-muted-foreground/40" /><p className="type-empty-title">{t("detail.notFound")}</p><p className="type-empty-description">{t("detail.notFoundDescription")}</p></div></div>;
  }
  const contact = data.contact;
  const channels = data.channels ?? [...data.calls.map((call) => call.transport), ...data.messages.map((message) => message.channel)];
  const displayName = getContactDisplayName({ ...contact, channels }, i18n.language, t);
  const phone = hasDisplayablePhone(contact.phone) ? contact.phone : null;

  return (
    <div className="flex flex-1 flex-col gap-6">
      <BackLink href="/contacts" label={t("detail.backToList")} />
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex flex-col gap-2">
          <h1 className="type-page-title ph-mask">{displayName}</h1>
          {getContactChannels(channels).length ? <ContactChannelIcons channels={channels} /> : null}
          {contact.operatorBlockedAt ? <div className="flex flex-wrap items-center gap-2"><Status variant={CONTACT_STATUS_VARIANTS.blocked}>{t("detail.blocking.badge")}</Status><span className="type-body-muted">{t("detail.blocking.blockedAtInline", { time: dateTime(contact.operatorBlockedAt, i18n.language) })}</span></div> : null}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button aria-label={t("table.actions.moreOptions")} size="icon-sm" variant="ghost" />}><Ellipsis /></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={!canMutate} onClick={() => setEditing(true)}><Pencil />{t("table.actions.editContact")}</DropdownMenuItem>
            <DropdownMenuItem disabled={!canMutate} onClick={() => setBlockDialogOpen(true)}>{contact.operatorBlockedAt ? <ShieldCheck /> : <ShieldBan />}{contact.operatorBlockedAt ? t("detail.blocking.unblockAction") : t("detail.blocking.blockAction")}</DropdownMenuItem>
            <DropdownMenuItem disabled={!canMutate} onClick={() => setDeleteDialogOpen(true)} variant="destructive"><Trash2 />{t("table.actions.deleteContact")}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        <MetadataField copied={copiedField === "phone"} copyLabel={t("detail.details.copy")} label={t("detail.metadata.phone")} maskValue {...(phone ? { onCopy: () => copy(phone, "phone") } : {})} value={phone ? formatPhoneNumberDisplay(phone, i18n.language) : "—"} />
        <MetadataField label={t("detail.metadata.email")} maskValue value={contact.email ?? "—"} />
        <MetadataField label={t("detail.metadata.firstSeen")} value={dateTime(contact.createdAt, i18n.language, true)} />
      </div>
      <Separator />
      <Surface className="grid grid-cols-2 sm:grid-cols-4">
        <StatCard label={t("detail.stats.calls")} value={data.activityCounts.calls} />
        <StatCard className="border-l border-border" label={t("detail.stats.messages")} value={data.activityCounts.messages} />
        <StatCard className="border-t border-border sm:border-l sm:border-t-0" label={t("detail.stats.appointments")} value={data.activityCounts.appointments} />
        <StatCard className="border-l border-t border-border sm:border-t-0" label={t("detail.stats.conversations")} value={data.activityCounts.conversations} />
      </Surface>

      <Tabs onValueChange={selectTab} value={tab}>
        <TabsList variant="pills">
          <TabsTrigger value="activity"><Activity className="size-4" />{t("detail.tabs.activity")}</TabsTrigger>
          <TabsTrigger value="appointments"><Calendar className="size-4" />{t("detail.tabs.appointments")}</TabsTrigger>
          <TabsTrigger value="details"><Info className="size-4" />{t("detail.tabs.details")}</TabsTrigger>
        </TabsList>
        <TabsContent value="activity"><ActivityTab data={data} locale={i18n.language} /></TabsContent>
        <TabsContent value="appointments"><AppointmentsTab appointments={data.appointments} locale={i18n.language} /></TabsContent>
        <TabsContent value="details"><DetailsTab address={data.address ?? null} businessId={business!.businessId} canMutate={canMutate} contact={contact} copiedField={copiedField} locale={i18n.language} onCopy={copy} passcode={data.passcode} /></TabsContent>
      </Tabs>

      <EditContactDialog address={data.address ?? null} businessId={business!.businessId} contact={editing ? contact : null} onOpenChange={(open) => { if (!open) setEditing(false); }} />
      <ConfirmActionDialog pendingLabel={t(contact.operatorBlockedAt ? "common:pending.unblocking" : "common:pending.blocking")} cancelLabel={t("detail.blocking.cancel")} confirmLabel={contact.operatorBlockedAt ? t("detail.blocking.unblockConfirm") : t("detail.blocking.blockConfirm")} confirmVariant={contact.operatorBlockedAt ? "default" : "destructive"} description={contact.operatorBlockedAt ? undefined : t("detail.blocking.blockDescription")} onConfirm={async () => { await updateBlock.mutateAsync(!contact.operatorBlockedAt); }} onOpenChange={(open) => { if (!updateBlock.isPending) setBlockDialogOpen(open); }} open={blockDialogOpen} pending={updateBlock.isPending} title={contact.operatorBlockedAt ? t("detail.blocking.unblockTitle") : t("detail.blocking.blockTitle")} />
      <ConfirmActionDialog pendingLabel={t("common:pending.deleting")} confirmVariant="destructive" cancelLabel={t("table.actions.deleteCancel")} confirmLabel={t("table.actions.deleteConfirm")} description={t("table.actions.deleteDescription")} onConfirm={async () => { await remove.mutateAsync(); }} onOpenChange={(open) => { if (!remove.isPending) setDeleteDialogOpen(open); }} open={deleteDialogOpen} pending={remove.isPending} title={t("table.actions.deleteTitle")} />
    </div>
  );
}

function StatCard({ className, label, value }: { className?: string; label: string; value: number }) {
  return <div className={cn("flex items-center px-4 py-3", className)}><div className="flex flex-col"><span className="type-metric-sm">{value}</span><span className="type-meta">{label}</span></div></div>;
}

function ActivityTab({ data, locale }: { data: Detail; locale: string }) {
  const { t } = useTranslation("contacts");
  const rows = useMemo(() => [
    ...data.calls.map((call) => ({ id: call.id, kind: "call" as const, timestamp: call.startedAt, call })),
    ...data.messages.map((message) => ({ id: message.id, kind: "message" as const, timestamp: message.createdAt, message })),
    ...data.appointments.map((appointment) => ({ id: appointment.id, kind: "appointment" as const, timestamp: appointment.startsAt, appointment })),
  ].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)), [data.appointments, data.calls, data.messages]);
  if (!rows.length) return <Empty icon={Activity} label={t("detail.activity.empty")} />;
  return <div className="relative flex flex-col py-4">
    {rows.length > 1 ? <div aria-hidden="true" className="absolute bottom-[42px] left-[19.5px] top-[42px] w-px bg-border" /> : null}
    {rows.map((row) => {
      const channel = row.kind === "call" ? normalizeChannel(row.call.transport) : row.kind === "message" ? normalizeChannel(row.message.channel) : null;
      const Icon = channel && channel !== "dashboard" && channel !== "api" ? CONTACT_CHANNEL_ICONS[channel] : row.kind === "call" ? Phone : row.kind === "message" ? MessageSquare : Calendar;
      let summary: React.ReactNode;
      if (row.kind === "call") {
        const duration = formatDuration(row.call.providerDurationSeconds);
        const callStatus = resolveCallStatus(row.call.status, row.call.disposition);
        summary = <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5"><span className="type-body border-b border-dashed border-muted-foreground/40 pb-0.5 transition-colors hover:border-current">{channel === "web_call" ? getChannelLabel(row.call.transport, t) : t("detail.activity.callInbound")}</span><span className="type-body-muted">{duration}</span><Status variant={callOutcomeVariant(callStatus)}>{t(callStatus === "completed" ? "detail.activity.callCompleted" : callStatus === "failed" ? "detail.activity.callFailed" : callStatus === "blocked" ? "detail.activity.callBlocked" : "detail.activity.callInProgress")}</Status></div>;
      } else if (row.kind === "message") {
        summary = channel === "sms" || !channel
          ? <span className="type-body">{t(row.message.direction === "outbound" ? "detail.activity.smsOutbound" : "detail.activity.smsInbound")}</span>
          : <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5"><span className="type-body">{getChannelLabel(row.message.channel, t)}</span><span className="type-body-muted">{t(row.message.direction === "outbound" ? "detail.activity.messageSent" : "detail.activity.messageReceived")}</span></div>;
      } else {
        summary = <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5"><span className="type-body">{t("detail.activity.appointmentScheduled")}</span>{row.appointment.serviceName ? <span className="type-body-muted">{row.appointment.serviceName}</span> : null}{row.appointment.staffName ? <span className="type-body-muted">{t("detail.activity.withStaff", { staff: row.appointment.staffName })}</span> : null}<Status variant={appointmentStatusVariant(row.appointment.status)}>{appointmentStatusLabel(row.appointment.status, t)}</Status></div>;
      }
      const content = <div className={cn("relative flex items-start gap-3 rounded-md py-2.5 pl-2 pr-2 transition-colors", row.kind === "call" && "cursor-pointer")}><div className="relative z-10 flex w-[23px] shrink-0 justify-center"><div className="mt-1 flex size-[23px] shrink-0 items-center justify-center bg-background"><Icon className="size-3.5 text-muted-foreground" /></div></div><div className="flex min-w-0 flex-1 items-start justify-between gap-3 pt-0.5"><div className="min-w-0 flex-1">{summary}</div><span className="type-meta shrink-0">{formatRelativeTime(row.timestamp, locale)}</span></div></div>;
      return row.kind === "call" ? <Link className="block no-underline" href={`/inbox?call=${encodeURIComponent(row.call.id)}`} key={`${row.kind}-${row.id}`}>{content}</Link> : <div key={`${row.kind}-${row.id}`}>{content}</div>;
    })}
  </div>;
}

function AppointmentsTab({ appointments, locale }: { appointments: Detail["appointments"]; locale: string }) {
  const { t } = useTranslation("contacts");
  if (!appointments.length) return <Empty icon={Calendar} label={t("detail.appointments.empty")} />;
  return <div className="flex flex-col gap-3 py-4">{appointments.map((appointment) => <Surface className="flex flex-col gap-3 px-4 py-3" key={appointment.id}><div className="flex items-start justify-between gap-3"><div className="flex flex-col gap-0.5"><span className="type-item-title">{appointment.serviceName ?? "—"}</span>{appointment.staffName ? <span className="type-body-muted">{t("detail.activity.withStaff", { staff: appointment.staffName })}</span> : null}</div><Status variant={appointmentStatusVariant(appointment.status)}>{appointmentStatusLabel(appointment.status, t)}</Status></div><Separator /><div className="grid grid-cols-2 gap-4 sm:grid-cols-3"><div className="flex flex-col gap-0.5"><span className="type-meta">{t("detail.appointments.dateTime")}</span><span className="type-body">{dateTime(appointment.startsAt, locale)}</span></div><div className="flex flex-col gap-0.5"><span className="type-meta">{t("detail.appointments.syncState")}</span><span className="type-body">{calendarSyncStateLabel(appointment.calendarSyncState, t)}</span></div><div className="flex flex-col gap-0.5"><span className="type-meta">{t("detail.appointments.channel")}</span><span className="type-body">{getChannelLabel(appointment.sourceChannel, t)}</span></div></div></Surface>)}</div>;
}

function DetailsTab({ address, businessId, canMutate, contact, copiedField, locale, onCopy, passcode }: { address: EditableContactAddress | null; businessId: string; canMutate: boolean; contact: NonNullable<Detail["contact"]>; copiedField: string | null; locale: string; onCopy: (text: string, field: string) => void; passcode: Detail["passcode"] }) {
  const { t } = useTranslation("contacts");
  const displayId = contact.legacyConvexId ?? contact.id;
  return <div className="py-4"><Surface className="flex flex-col">
    <DetailSection className="ph-mask" title={t("detail.details.contactInfoTitle")}><DescriptionList rows={[[t("detail.details.name"), contact.name ?? t("detail.details.notSet")], [t("detail.details.phone"), hasDisplayablePhone(contact.phone) ? formatPhoneNumberDisplay(contact.phone, locale) : t("detail.details.notSet")], [t("detail.details.email"), contact.email ?? t("detail.details.notSet")], [t("detail.details.address"), address ? formatAddress(address, locale) : t("detail.details.notSet")], [t("detail.details.timezone"), contact.timezone ?? t("detail.details.notSet")], [t("detail.details.preferredLocale"), contact.preferredLocale ? new Intl.DisplayNames([intlLocale(locale)], { type: "language" }).of(contact.preferredLocale) ?? contact.preferredLocale : t("detail.details.notSet")]]} /></DetailSection>
    <DetailSection className="border-t" title={t("detail.details.blockingTitle")}><DescriptionList rows={[[t("detail.details.blockingStatus"), contact.operatorBlockedAt ? t("detail.blocking.badge") : t("detail.blocking.active")], [t("detail.details.blockedAt"), contact.operatorBlockedAt ? dateTime(contact.operatorBlockedAt, locale) : t("detail.details.notSet")], [t("detail.details.blockedBy"), t("detail.details.notSet")]]} /></DetailSection>
    <DetailSection className="border-t" title={t("detail.details.smsConsentTitle")}><DescriptionList rows={[[t("detail.details.smsConsentStatus"), contact.smsConsentStatus ? smsConsentStatusLabel(contact.smsConsentStatus, t) : t("detail.details.notSet")], [t("detail.details.smsConsentUpdatedAt"), contact.smsConsentUpdatedAt ? dateTime(contact.smsConsentUpdatedAt, locale) : t("detail.details.notSet")], [t("detail.details.smsConsentSource"), contact.smsConsentSource ?? t("detail.details.notSet")]]} /></DetailSection>
    <ContactPasscodeSection businessId={businessId} canMutate={canMutate} contactId={contact.id} locale={locale} passcode={passcode} />
    <DetailSection className="border-t" title={t("detail.details.systemTitle")}><dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-6 gap-y-3"><dt className="type-meta">{t("detail.details.contactId")}</dt><dd className="flex items-center gap-1.5"><span className="type-technical-value">{truncateId(displayId)}</span><button aria-label={t("detail.details.copy")} className={cn("text-muted-foreground", copiedField === "contactId" && "text-emerald-500")} onClick={() => onCopy(displayId, "contactId")} type="button">{copiedField === "contactId" ? <CheckCircle2 className="size-3" /> : <Copy className="size-3" />}</button></dd><dt className="type-meta">{t("detail.details.createdAt")}</dt><dd className="type-body">{dateTime(contact.createdAt, locale)}</dd></dl></DetailSection>
  </Surface></div>;
}

function DescriptionList({ rows }: { rows: Array<[string, string]> }) {
  return <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-6 gap-y-3">{rows.map(([label, value]) => <div className="contents" key={label}><dt className="type-meta">{label}</dt><dd className="type-body whitespace-pre-line">{value}</dd></div>)}</dl>;
}

function Empty({ icon: Icon, label }: { icon: typeof Activity; label: string }) {
  return <div className="flex flex-col items-center gap-2 py-16 text-center"><Icon className="size-8 text-muted-foreground/40" /><p className="type-empty-description">{label}</p></div>;
}

/**
 * The contact page while it loads: the back link stays real, since it needs no data, and the rest takes the real
 * page's shape. Fixed text is a placeholder holding its real text, hidden, so each is as wide as the text.
 */
function DetailSkeleton({ t }: { t: (key: string) => string }) {
  const metadata = ["phone", "email", "firstSeen"] as const;
  const stats = [["calls", ""], ["messages", "border-l border-border"], ["appointments", "border-t border-border sm:border-l sm:border-t-0"], ["conversations", "border-l border-t border-border sm:border-t-0"]] as const;
  const tabs = [["activity", Activity], ["appointments", Calendar], ["details", Info]] as const;
  return (
    <div aria-busy="true" className="flex flex-1 flex-col gap-6">
      <BackLink href="/contacts" label={t("detail.backToList")} />
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex flex-col gap-2">
          <div className="flex h-[37.5px] items-center"><Skeleton className="h-8 w-64 max-w-full" /></div>
          <div className="flex items-center gap-1">
            {[0, 1].map((icon) => <div className="flex size-7 items-center justify-center" key={icon}><Skeleton className="size-3.5" /></div>)}
          </div>
        </div>
        <Skeleton className="size-8" />
      </div>

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        {metadata.map((field) => (
          <div className="flex flex-col gap-1" key={field}>
            <HiddenTextSkeleton className="type-meta">{t(`detail.metadata.${field}`)}</HiddenTextSkeleton>
            <div className="flex h-6 items-center"><Skeleton className="h-4 w-28 max-w-full" /></div>
          </div>
        ))}
      </div>
      <Separator />
      <Surface className="grid grid-cols-2 sm:grid-cols-4">
        {stats.map(([stat, border]) => (
          <div className={cn("flex items-center px-4 py-3", border)} key={stat}>
            <div className="flex flex-col">
              <HiddenTextSkeleton className="type-metric-sm">0</HiddenTextSkeleton>
              <HiddenTextSkeleton className="type-meta">{t(`detail.stats.${stat}`)}</HiddenTextSkeleton>
            </div>
          </div>
        ))}
      </Surface>

      <div>
        <div className="scroll-row items-center gap-2">
          {tabs.map(([tab, Icon]) => (
            <Skeleton aria-hidden="true" className="inline-flex h-9 items-center gap-1.5 rounded-full px-4 type-title whitespace-nowrap" key={tab}>
              <Icon className="invisible size-4" />
              <span className="invisible">{t(`detail.tabs.${tab}`)}</span>
            </Skeleton>
          ))}
        </div>
        <div className="flex flex-col py-4">
          {[0, 1, 2].map((row) => (
            <div className="flex items-start gap-3 py-2.5 pl-2 pr-2" key={row}>
              <div className="flex w-[23px] shrink-0 justify-center"><Skeleton className="mt-1 size-[23px] rounded-full" /></div>
              <div className="flex min-w-0 flex-1 items-start justify-between gap-3 pt-0.5">
                <div className="flex h-6 items-center"><Skeleton className="h-4 w-48 max-w-full" /></div>
                <div className="flex h-4 items-center"><Skeleton className="h-3 w-14" /></div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
