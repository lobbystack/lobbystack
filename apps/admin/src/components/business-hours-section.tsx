"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { Clock, Copy, MoreHorizontal, Plus, X } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { BookingMode, HoursWindow } from "@lobbystack/shared";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DatePicker } from "@/components/ui/date-picker";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Switch } from "@/components/ui/switch";
import { TimePicker } from "@/components/ui/time-picker";
import { useTimeFormatPreference } from "@/components/appearance-provider";
import { useTelemetry } from "@/components/product-analytics";
import { intlLocale } from "@/lib/locale";
import { requestJson } from "@/lib/request-json";

export type HoursSource = "none" | "generated" | "operator";
/** A dated closure, such as Christmas Day, in local times like 2026-12-25T00:00 to 2026-12-25T23:59 in the business's timezone. */
export type Closure = { startsAt: string; endsAt: string; reason: string };
export type BusinessHoursState = { timezone: string; hoursSource: HoursSource; bookingMode: BookingMode; hours: HoursWindow[]; closures: Closure[] };

/** Where the dashboard edits opening hours. */
export const HOURS_EDITOR_HREF = "/business#opening-hours";
const MAX_WINDOWS_PER_DAY = 4;
const MAX_CLOSURES = 50;
const MAX_CLOSURE_REASON_LENGTH = 100;
// Monday first; dayOfWeek counts from Sunday.
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
// A Sunday, so 2024-01-07 plus dayOfWeek days falls on that weekday.
const SUNDAY = Date.UTC(2024, 0, 7, 12);

/** One opening window as the editor shows it, "09:00" to "17:00". */
export type HoursWindowInput = { open: string; close: string };
type Window = HoursWindowInput;

export function businessHoursQueryKey(businessId: string) {
  return ["business-hours", businessId] as const;
}

export function useBusinessHours(businessId: string) {
  const query = useQuery({
    queryKey: businessHoursQueryKey(businessId),
    queryFn: () => requestJson<BusinessHoursState>(`/api/hours?businessId=${encodeURIComponent(businessId)}`),
    enabled: Boolean(businessId),
  });
  // Ignore anything that isn't an hours response, so a failed or odd reply never shows a false warning.
  const data = query.data && Array.isArray(query.data.hours) ? query.data : undefined;
  return { ...query, data };
}

/** True when instant booking is on but nothing is bookable, because the business has no opening hours. */
export function needsHoursForBooking(state: BusinessHoursState | undefined): boolean {
  return Boolean(state && state.bookingMode === "instant" && state.hours.length === 0);
}

const clock = (minutes: number) => `${String(Math.floor(minutes / 60) % 24).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

function minutesOf(value: string, closing: boolean): number | undefined {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return undefined;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  // A time input can't show 24:00, so midnight as a closing time means the end of the day.
  return closing && minutes === 0 ? 1440 : minutes;
}

export function toDays(hours: HoursWindow[]): Window[][] {
  const days: Window[][] = Array.from({ length: 7 }, () => []);
  for (const window of hours) days[window.dayOfWeek]?.push({ open: clock(window.openMinutes), close: clock(window.closeMinutes) });
  return days;
}

/** The windows to save, or the first day whose windows don't close after they open or overlap. */
export function windowsForSave(days: Window[][]): { ok: true; hours: HoursWindow[] } | { ok: false; dayOfWeek: number } {
  const hours: HoursWindow[] = [];
  for (const dayOfWeek of DAY_ORDER) {
    const windows = (days[dayOfWeek] ?? []).map((window) => ({ dayOfWeek, openMinutes: minutesOf(window.open, false), closeMinutes: minutesOf(window.close, true) }));
    const sorted = windows.slice().sort((left, right) => (left.openMinutes ?? 0) - (right.openMinutes ?? 0));
    const valid = sorted.every((window, index) => window.openMinutes !== undefined && window.closeMinutes !== undefined && window.closeMinutes > window.openMinutes && (index === 0 || window.openMinutes >= (sorted[index - 1]!.closeMinutes ?? 0)));
    if (!valid) return { ok: false, dayOfWeek };
    hours.push(...sorted as HoursWindow[]);
  }
  return { ok: true, hours };
}

/** The time now in the business's timezone, in a datetime-local input's format. */
function localNow(timezone: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/** The first closure, by position, that doesn't end after it starts, has ended by `now`, ends more than two years later, or overlaps another. Local times compare as text. */
export function closuresForSave(closures: Closure[], now: string): { ok: true } | { ok: false; index: number; problem: "order" | "ended" | "far" | "overlap" } {
  const latestEnd = `${Number(now.slice(0, 4)) + 2}${now.slice(4)}`;
  for (const [index, closure] of closures.entries()) {
    if (!closure.startsAt || !closure.endsAt || closure.endsAt <= closure.startsAt) return { ok: false, index, problem: "order" };
    if (closure.endsAt <= now) return { ok: false, index, problem: "ended" };
    if (closure.endsAt > latestEnd) return { ok: false, index, problem: "far" };
  }
  const byStart = closures.map((_, index) => index).sort((left, right) => closures[left]!.startsAt.localeCompare(closures[right]!.startsAt));
  for (let position = 1; position < byStart.length; position += 1) {
    const index = byStart[position]!;
    if (closures[index]!.startsAt < closures[byStart[position - 1]!]!.endsAt) return { ok: false, index, problem: "overlap" };
  }
  return { ok: true };
}

/** `bookingMode` overrides the saved mode, so the row reacts as soon as the booking setting above it changes. */
export function BusinessHoursSection({ businessId, canManage, bookingMode }: { businessId: string; canManage: boolean; bookingMode?: BusinessHoursState["bookingMode"] }) {
  const { t } = useTranslation("agent");
  const telemetry = useTelemetry();
  const queryClient = useQueryClient();
  const query = useBusinessHours(businessId);
  const state = query.data;
  const [days, setDays] = useState<Window[][]>(() => toDays([]));
  const [closures, setClosures] = useState<Closure[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [invalidClosure, setInvalidClosure] = useState<number | null>(null);
  const errorId = useId();
  const [saving, setSaving] = useState(false);
  // Collapsed to a one-line summary unless a link points here, such as the Getting started step.
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (canManage && window.location.hash === "#opening-hours") setEditing(true);
  }, [canManage]);
  useEffect(() => { if (state) { setDays(toDays(state.hours)); setClosures(state.closures); } }, [state]);
  const [dayNames] = useDayNames();
  const loading = !businessId || query.isLoading;
  // Instant booking offers nothing without hours, so say so here instead of in a second banner.
  const needsHours = needsHoursForBooking(state && bookingMode ? { ...state, bookingMode } : state);
  const disabled = !canManage || saving || !state;

  function update(dayOfWeek: number, windows: Window[]) {
    setDays((current) => current.map((day, index) => (index === dayOfWeek ? windows : day)));
    setError(null);
    setInvalidClosure(null);
  }

  function updateClosures(next: Closure[]) {
    setClosures(next);
    setError(null);
    setInvalidClosure(null);
  }

  async function save() {
    if (!state) return;
    const result = windowsForSave(days);
    if (!result.ok) {
      setError(t("hours.invalid", { day: dayNames[result.dayOfWeek] }));
      return;
    }
    const checked = closuresForSave(closures, localNow(state.timezone));
    if (!checked.ok) {
      setError(t(`hours.closures.${checked.problem}`));
      setInvalidClosure(checked.index);
      return;
    }
    setSaving(true);
    try {
      const saved = await requestJson<BusinessHoursState>(`/api/hours?businessId=${encodeURIComponent(businessId)}`, { method: "PUT", body: JSON.stringify({ hours: result.hours, closures }) });
      queryClient.setQueryData(businessHoursQueryKey(businessId), saved);
      // The appointments calendar shows the closures.
      void queryClient.invalidateQueries({ queryKey: ["time-off", businessId] });
      telemetry.track("web.agent.settings_saved", { businessId, setting: "hours" });
      toast.success(t("actions.saved"));
      setEditing(false);
    } catch {
      // The server refuses what the check above missed, such as a closure that ended since it ran. Check
      // again to point at it in the operator's language; the server's own message is English.
      const recheck = closuresForSave(closures, localNow(state.timezone));
      if (recheck.ok) toast.error(t("actions.saveFailed"));
      else {
        setError(t(`hours.closures.${recheck.problem}`));
        setInvalidClosure(recheck.index);
      }
    } finally {
      setSaving(false);
    }
  }

  const note = state?.hoursSource === "generated" ? t("hours.generated") : null;
  function close() {
    setEditing(false);
    setError(null);
    setInvalidClosure(null);
    if (state) { setDays(toDays(state.hours)); setClosures(state.closures); }
  }
  return (
    <>
      <Item className="scroll-mt-6 rounded-none border-x-0 border-t-0 border-b border-border last:border-b-0" id="opening-hours" variant="default">
        <ItemContent>
          <ItemTitle>{t("hours.title")}</ItemTitle>
          <ItemDescription>{t("hours.hint")}</ItemDescription>
          {/* The hours and closures open with Edit, or View for someone who can't change them. */}
          {state && state.hours.length === 0 ? <ItemDescription data-testid="hours-status">{t(needsHours ? "hours.neededForBooking" : "hours.notSet")}</ItemDescription> : null}
          {note ? <ItemDescription data-testid="hours-note">{note}</ItemDescription> : null}
        </ItemContent>
        <ItemActions>
          <Button disabled={loading} onClick={() => setEditing(true)} size="sm" type="button" variant={needsHours && canManage ? "default" : "outline"}>{t(!canManage ? "hours.view" : needsHours ? "hours.add" : "hours.edit")}</Button>
        </ItemActions>
      </Item>
      <Dialog onOpenChange={(open) => { if (!open && !saving) close(); }} open={editing}>
        <DialogContent className="flex max-h-[85vh] flex-col gap-4">
          <DialogHeader><DialogTitle>{t("hours.title")}</DialogTitle></DialogHeader>
          <div className="-mx-1 flex flex-col overflow-x-hidden overflow-y-auto px-1">
            <WeeklyHoursEditor days={days} disabled={disabled} onChange={update} />
            <div className="flex flex-col gap-4 py-3">
              <div className="flex flex-col gap-1">
                <span className="type-title">{t("hours.closures.title")}</span>
                <p className="type-body-muted">{t("hours.closures.description", { timezone: state?.timezone })}</p>
              </div>
              {closures.map((closure, index) => {
                const edit = (change: Partial<Closure>) => updateClosures(closures.map((item, position) => (position === index ? { ...item, ...change } : item)));
                const invalid = invalidClosure === index || undefined;
                const describedBy = invalid && error ? errorId : undefined;
                const number = index + 1;
                return (
                  <div className="flex items-start gap-2" key={index}>
                    <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
                      <ClosureMoment dateLabel={t("hours.closures.startsAt", { number })} defaultTime="00:00" describedBy={describedBy} disabled={disabled} invalid={invalid} onChange={(startsAt) => edit({ startsAt })} timeLabel={t("hours.closures.startTime", { number })} value={closure.startsAt} />
                      <ClosureMoment dateLabel={t("hours.closures.endsAt", { number })} defaultTime="23:59" describedBy={describedBy} disabled={disabled} invalid={invalid} min={closure.startsAt.slice(0, 10)} onChange={(endsAt) => edit({ endsAt })} timeLabel={t("hours.closures.endTime", { number })} value={closure.endsAt} />
                      <Input aria-label={t("hours.closures.reason", { number })} className="sm:col-span-2" disabled={disabled} maxLength={MAX_CLOSURE_REASON_LENGTH} onChange={(event) => edit({ reason: event.target.value })} placeholder={t("hours.closures.reasonPlaceholder")} value={closure.reason} />
                    </div>
                    <Button aria-label={t("hours.closures.remove", { number })} disabled={disabled} onClick={() => updateClosures(closures.filter((_, position) => position !== index))} size="icon-sm" type="button" variant="ghost"><X /></Button>
                  </div>
                );
              })}
              {closures.length < MAX_CLOSURES ? (
                <Button className="w-fit" disabled={disabled} onClick={() => updateClosures([...closures, { startsAt: "", endsAt: "", reason: "" }])} size="sm" type="button" variant="ghost"><Plus />{t("hours.closures.add")}</Button>
              ) : null}
            </div>
          </div>
          {error ? <p className="type-body text-destructive" id={errorId} role="alert">{error}</p> : null}
          <DialogFooter>
            <Button disabled={saving} onClick={close} type="button" variant="outline">{t("hours.cancel")}</Button>
            <Button disabled={disabled || loading} loading={saving} loadingLabel={t("actions.saving")} onClick={() => void save()} type="button">{t("hours.save")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Weekday names in the interface language, long and short, Sunday first. */
export function useDayNames(): [string[], string[]] {
  const { i18n } = useTranslation("agent");
  return useMemo(() => (["long", "short"] as const).map((weekday) => {
    const format = new Intl.DateTimeFormat(intlLocale(i18n.language), { weekday, timeZone: "UTC" });
    return Array.from({ length: 7 }, (_, day) => format.format(new Date(SUNDAY + day * 86_400_000)));
  }), [i18n.language]) as [string[], string[]];
}

/**
 * A closure's start or end: a date picker and a time picker for "YYYY-MM-DDTHH:mm".
 * The time starts at `defaultTime` and stays disabled until a date is picked. A start opens the day at 00:00 and an end
 * closes it at 23:59, so the dates alone cover whole days: the same date twice closes that day, and Mon to Tue closes both.
 */
function ClosureMoment({ value, onChange, dateLabel, timeLabel, describedBy, disabled, invalid, min, defaultTime }: { value: string; onChange: (value: string) => void; dateLabel: string; timeLabel: string; describedBy: string | undefined; disabled: boolean; invalid: true | undefined; min?: string; defaultTime: string }) {
  const { i18n, t } = useTranslation("agent");
  const hourCycle = useTimeFormatPreference() ?? "24h";
  const [date = "", time = defaultTime] = value.split("T");
  const pickerLabels = { hours: t("hours.picker.hours"), minutes: t("hours.picker.minutes"), period: t("hours.picker.period") };
  const pickerTitles = { hours: t("hours.picker.hoursTitle"), minutes: t("hours.picker.minutesTitle") };
  return (
    <div className="flex min-w-0 gap-2">
      <DatePicker aria-describedby={describedBy} aria-label={dateLabel} className="min-w-0 flex-1" disabled={disabled} invalid={Boolean(invalid)} language={i18n.language} locale={intlLocale(i18n.language)} {...(min ? { min } : {})} onChange={(day) => onChange(`${day}T${time || defaultTime}`)} value={date} />
      <TimePicker aria-label={timeLabel} className="w-28 shrink-0" columnLabels={pickerLabels} columnTitles={pickerTitles} disabled={disabled || !date} hourCycle={hourCycle} locale={intlLocale(i18n.language)} onChange={(next) => onChange(`${date}T${next}`)} value={time} />
    </div>
  );
}

/** A day's hours when it opens: 9 to 5. */
const DEFAULT_DAY: HoursWindowInput[] = [{ open: "09:00", close: "17:00" }];
/** Midnight to midnight, which saves as 0 to 1440. */
const ALL_DAY: HoursWindowInput[] = [{ open: "00:00", close: "00:00" }];

/** True when a day's only window runs from midnight to midnight. */
export function isOpenAllDay(windows: HoursWindowInput[]): boolean {
  return windows.length === 1 && windows[0]!.open === "00:00" && windows[0]!.close === "00:00";
}

/**
 * The week's windows, Monday first: a switch opens or closes each day, and a day can have up to four windows or be open 24 hours.
 * Each day's menu copies its hours, or its closed state, to the other six. Employees' hours use it too.
 */
export function WeeklyHoursEditor({ days, disabled, onChange: update }: { days: HoursWindowInput[][]; disabled: boolean; onChange: (dayOfWeek: number, windows: HoursWindowInput[]) => void }) {
  const { i18n, t } = useTranslation("agent");
  const hourCycle = useTimeFormatPreference() ?? "24h";
  const pickerLabels = { hours: t("hours.picker.hours"), minutes: t("hours.picker.minutes"), period: t("hours.picker.period") };
  const pickerTitles = { hours: t("hours.picker.hoursTitle"), minutes: t("hours.picker.minutesTitle") };
  const [dayNames] = useDayNames();
  function copyToAllDays(from: number, windows: HoursWindowInput[]) {
    for (const dayOfWeek of DAY_ORDER) if (dayOfWeek !== from) update(dayOfWeek, windows.map((window) => ({ ...window })));
  }
  return (
    <div className="flex flex-col">
      {DAY_ORDER.map((dayOfWeek) => {
        const windows = days[dayOfWeek] ?? [];
        const day = dayNames[dayOfWeek] ?? "";
        const allDay = isOpenAllDay(windows);
        return (
          <div className="flex flex-col gap-2 border-b border-border py-3 last:border-b-0" key={dayOfWeek}>
            <div className="flex items-center justify-between gap-2">
              <span className="type-title">{day}</span>
              <div className="flex items-center gap-2">
                <DropdownMenu>
                  <DropdownMenuTrigger render={<Button aria-label={t("hours.dayOptions", { day })} disabled={disabled} size="icon-sm" type="button" variant="ghost"><MoreHorizontal /></Button>} />
                  <DropdownMenuContent align="end" className="w-fit min-w-0">
                    <DropdownMenuItem onClick={() => copyToAllDays(dayOfWeek, windows)}><Copy />{t("hours.copyToAll")}</DropdownMenuItem>
                    <DropdownMenuItem onClick={() => update(dayOfWeek, allDay ? DEFAULT_DAY : ALL_DAY)}><Clock />{t(allDay ? "hours.setHours" : "hours.open24")}</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <Switch aria-label={t("hours.openOn", { day })} checked={windows.length > 0} disabled={disabled} onCheckedChange={(checked) => update(dayOfWeek, checked ? DEFAULT_DAY : [])} />
              </div>
            </div>
            {allDay ? <span className="type-body">{t("hours.open24")}</span> : windows.length ? (
              <div className="flex min-w-0 flex-col gap-2">
                {windows.map((window, index) => (
                  <div className="flex items-center gap-2" key={index}>
                    <TimePicker aria-label={t("hours.opensAt", { day })} className="w-32 min-w-0 shrink" columnLabels={pickerLabels} columnTitles={pickerTitles} disabled={disabled} hourCycle={hourCycle} locale={intlLocale(i18n.language)} onChange={(open) => update(dayOfWeek, windows.map((item, position) => (position === index ? { ...item, open } : item)))} value={window.open} />
                    <span aria-hidden="true" className="text-muted-foreground">–</span>
                    <TimePicker aria-label={t("hours.closesAt", { day })} className="w-32 min-w-0 shrink" columnLabels={pickerLabels} columnTitles={pickerTitles} disabled={disabled} hourCycle={hourCycle} locale={intlLocale(i18n.language)} onChange={(close) => update(dayOfWeek, windows.map((item, position) => (position === index ? { ...item, close } : item)))} value={window.close} />
                    {windows.length > 1 ? <Button aria-label={t("hours.removeWindow")} disabled={disabled} onClick={() => update(dayOfWeek, windows.filter((_, position) => position !== index))} size="icon-sm" type="button" variant="ghost"><X /></Button> : null}
                  </div>
                ))}
                {windows.length < MAX_WINDOWS_PER_DAY ? (
                  <Button className="w-fit" disabled={disabled} onClick={() => update(dayOfWeek, [...windows, { open: windows.at(-1)?.close ?? "13:00", close: "17:00" }])} size="sm" type="button" variant="ghost"><Plus />{t("hours.addWindow")}</Button>
                ) : null}
              </div>
            ) : <span className="type-body-muted">{t("hours.closed")}</span>}
          </div>
        );
      })}
    </div>
  );
}
