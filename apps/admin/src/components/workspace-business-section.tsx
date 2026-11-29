"use client";

import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { intlLocale, runtimeLocales, type RuntimeLocale } from "@lobbystack/shared";
import { currencyRegion, runtimeLocaleRegion } from "@/lib/country-flag";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";

import { BusinessHoursSection } from "@/components/business-hours-section";
import { useTelemetry } from "@/components/product-analytics";
import { settingRowClassName } from "@/components/text-setting-row";
import { Button } from "@/components/ui/button";
import { Flag } from "@/components/flag";
import { Combobox, ComboboxCollection, ComboboxContent, ComboboxEmpty, ComboboxGroup, ComboboxSearch, ComboboxItem, ComboboxLabel, ComboboxList, ComboboxTrigger, ComboboxValue } from "@/components/ui/combobox";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { ProfileDescriptionSkeleton } from "@/components/loading-skeletons";
import { Surface } from "@/components/ui/surface";
import { useAgentSettingsQuery, useSaveWorkspace, type WorkspacePatch } from "@/hooks/use-agent-settings";
import { availableTimeZones, groupTimeZones, isTimeZoneRegion, type TimeZoneOption } from "@/lib/time-zones";

type TimeZoneItemGroup = { value: string; label: string; items: TimeZoneOption[] };

type CurrencyOption = { id: string; label: string };

// Matches SelectTrigger, so the searchable timezone picker looks like the selects beside it.
const COMBOBOX_TRIGGER_CLASS = "flex h-9 w-full min-w-0 items-center justify-between gap-1.5 rounded-xl border border-input bg-input/30 px-3 py-2 text-base md:text-sm whitespace-nowrap transition-colors outline-none enabled:hover:bg-input/50 group-has-[[data-slot=field-label]:hover]/field:enabled:bg-input/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 sm:w-56";

/** The workspace's business details, which every agent shares: the business profile, languages, time zone, currency and opening hours. */
export function WorkspaceBusinessSection({ businessId, canManage, heading = true }: { businessId: string; canManage: boolean; /** Off on the page of the same name, whose header already says it. */ heading?: boolean }) {
  const { i18n, t } = useTranslation(["agent", "common", "settings"]);
  const telemetry = useTelemetry();
  const queryClient = useQueryClient();
  const query = useAgentSettingsQuery(businessId);
  const saveWorkspace = useSaveWorkspace(businessId);
  const configuration = query.data;
  const isLoadingConfiguration = !businessId || query.isLoading;
  const persistedProfile = configuration?.profile;
  // AI writes the profile from the knowledge; the sign-up placeholder isn't one, so it shows as empty.
  const businessProfile = persistedProfile && persistedProfile.summarySource !== "placeholder" ? persistedProfile.summary.trim() : "";
  const savedTimezone = configuration?.business?.timezone ?? "";
  // Built once the business's zone loads, so the server render and hydration agree.
  const timeZoneGroups = useMemo(() => savedTimezone ? groupTimeZones(availableTimeZones(savedTimezone), intlLocale(i18n.language)) : [], [savedTimezone, i18n.language]);
  const timeZoneItems = useMemo<TimeZoneItemGroup[]>(() => timeZoneGroups.map((group) => ({
    value: group.region ?? "",
    label: group.region === null ? "" : isTimeZoneRegion(group.region) ? t(`agent:fields.timezone.regions.${group.region.toLowerCase()}`) : group.region,
    items: group.zones,
  })), [t, timeZoneGroups]);
  const currencyItems = useMemo<CurrencyOption[]>(() => {
    const names = new Intl.DisplayNames([intlLocale(i18n.language)], { type: "currency", fallback: "code" });
    return Intl.supportedValuesOf("currency").map((code) => ({ id: code, label: `${code} · ${names.of(code) ?? code}` }));
  }, [i18n.language]);

  const [isProfileOpen, setIsProfileOpen] = useState(false);

  const [defaultLocale, setDefaultLocale] = useState<RuntimeLocale>("en");
  const [isLocaleSaving, setIsLocaleSaving] = useState(false);
  // "default" follows the caller language.
  const [teamLocale, setTeamLocale] = useState<RuntimeLocale | "default">("default");
  const [isTeamLocaleSaving, setIsTeamLocaleSaving] = useState(false);
  const [timezone, setTimezone] = useState("");
  const [isTimezoneSaving, setIsTimezoneSaving] = useState(false);
  const [currency, setCurrency] = useState("");
  const [isCurrencySaving, setIsCurrencySaving] = useState(false);
  useEffect(() => {
    setTimezone(configuration?.business?.timezone ?? "");
    setCurrency(configuration?.business?.currency ?? "");
    setDefaultLocale(configuration?.business?.defaultLocale ?? "en");
    setTeamLocale(configuration?.business?.teamLocale ?? "default");
  }, [configuration]);

  async function save(patch: WorkspacePatch, setting: string, refetchType: "active" | "none" = "active"): Promise<boolean> {
    try {
      await saveWorkspace(patch, refetchType);
      telemetry.track("web.agent.settings_saved", { businessId, setting });
      toast.success(t("agent:actions.saved"));
      return true;
    } catch {
      toast.error(t("agent:actions.saveFailed"));
      return false;
    }
  }

  async function saveLocale(next: RuntimeLocale) {
    if (!canManage || !persistedProfile) return;
    setIsLocaleSaving(true);
    await save({ defaultLocale: next }, "default_locale");
    setIsLocaleSaving(false);
  }

  async function saveTeamLocale(next: RuntimeLocale | "default") {
    if (!canManage || !persistedProfile) return;
    setIsTeamLocaleSaving(true);
    await save({ teamLocale: next === "default" ? null : next }, "team_locale");
    setIsTeamLocaleSaving(false);
  }

  async function saveTimezone(nextTimezone: string): Promise<void> {
    if (!canManage) return;
    const previous = timezone;
    setTimezone(nextTimezone);
    setIsTimezoneSaving(true);
    // A refetch resets every unsaved draft on this page, so the saved settings only go stale.
    if (!await save({ timezone: nextTimezone }, "timezone", "none")) setTimezone(previous);
    setIsTimezoneSaving(false);
  }

  async function saveCurrency(nextCurrency: string): Promise<void> {
    if (!canManage) return;
    const previous = currency;
    setCurrency(nextCurrency);
    setIsCurrencySaving(true);
    try {
      await saveWorkspace({ currency: nextCurrency }, "none");
      // Service prices show in this currency.
      await queryClient.invalidateQueries({ queryKey: ["catalog", businessId] });
      telemetry.track("web.agent.settings_saved", { businessId, setting: "currency" });
      toast.success(t("agent:actions.saved"));
    } catch {
      setCurrency(previous);
      toast.error(t("agent:actions.saveFailed"));
    } finally {
      setIsCurrencySaving(false);
    }
  }

  return (
    <div aria-busy={isLoadingConfiguration || undefined} className="flex w-full flex-col gap-8">
      <section className="flex flex-col gap-3">
        {heading ? <h2 className="type-title">{t("agent:businessDetails.title")}</h2> : null}
        <Surface className="flex flex-col">
          <Item className={settingRowClassName} variant="default">
            <ItemContent>
              <ItemTitle>{t("agent:fields.profile.label")}</ItemTitle>
              {isLoadingConfiguration ? (
                <ProfileDescriptionSkeleton label={t("agent:fields.profile.empty")} />
              ) : (
                <ItemDescription className="whitespace-pre-line">{businessProfile || t("agent:fields.profile.empty")}</ItemDescription>
              )}
            </ItemContent>
            {businessProfile ? (
              <ItemActions className="w-full justify-end self-center sm:w-auto">
                <Button aria-label={t("agent:fields.profile.viewLabel", { field: t("agent:fields.profile.label") })} onClick={() => setIsProfileOpen(true)} size="sm" type="button" variant="outline">
                  {t("agent:fields.profile.view")}
                </Button>
              </ItemActions>
            ) : null}
            <Dialog onOpenChange={setIsProfileOpen} open={isProfileOpen}>
              {/* As the services dialog does: the header stays, and a long profile scrolls under it. */}
              <DialogContent className="max-h-[calc(100svh-2rem)] grid-rows-[auto_minmax(0,1fr)]">
                <DialogHeader><DialogTitle>{t("agent:fields.profile.label")}</DialogTitle></DialogHeader>
                <div className="-m-1 min-h-0 overflow-y-auto p-1"><p className="whitespace-pre-line type-body">{businessProfile}</p></div>
              </DialogContent>
            </Dialog>
          </Item>

          <Item className={settingRowClassName} variant="default">
            <ItemContent>
              <ItemTitle>{t("agent:fields.defaultLocale.label")}</ItemTitle>
              <ItemDescription>{t("agent:fields.defaultLocale.hint")}</ItemDescription>
            </ItemContent>
            <ItemActions className="w-full sm:w-auto">
              {isLoadingConfiguration ? (
                <Skeleton className="h-10 w-full rounded-md sm:w-52" />
              ) : (
                <Select
                  disabled={!canManage || isLocaleSaving}
                  items={runtimeLocales.map((code) => ({ value: code, label: t(`common:callerLanguage.${code}`) }))}
                  onValueChange={(value) => {
                    const nextLocale = ((value as RuntimeLocale | null) || "en");
                    setDefaultLocale(nextLocale);
                    void saveLocale(nextLocale);
                  }}
                  value={defaultLocale}
                >
                  <SelectTrigger aria-label={t("agent:fields.defaultLocale.label")} className="w-full sm:w-52 *:data-[slot=select-value]:gap-2" id="agent-default-language" loading={isLocaleSaving}><SelectValue>{(value: RuntimeLocale | null) => value ? <><Flag region={runtimeLocaleRegion(value)} /><span className="truncate">{t(`common:callerLanguage.${value}`)}</span></> : null}</SelectValue></SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {runtimeLocales.map((code) => <SelectItem key={code} value={code}><Flag region={runtimeLocaleRegion(code)} />{t(`common:callerLanguage.${code}`)}</SelectItem>)}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              )}
            </ItemActions>
          </Item>

          <Item className={settingRowClassName} variant="default">
            <ItemContent>
              <ItemTitle>{t("agent:fields.teamLocale.label")}</ItemTitle>
              <ItemDescription>{t("agent:fields.teamLocale.hint")}</ItemDescription>
            </ItemContent>
            <ItemActions className="w-full sm:w-auto">
              {isLoadingConfiguration ? (
                <Skeleton className="h-10 w-full rounded-md sm:w-52" />
              ) : (
                <Select
                  disabled={!canManage || isTeamLocaleSaving}
                  items={[{ value: "default", label: t("agent:fields.teamLocale.sameAsCaller") }, ...runtimeLocales.map((code) => ({ value: code, label: t(`common:callerLanguage.${code}`) }))]}
                  onValueChange={(value) => {
                    const next = ((value as RuntimeLocale | "default" | null) || "default");
                    setTeamLocale(next);
                    void saveTeamLocale(next);
                  }}
                  value={teamLocale}
                >
                  <SelectTrigger aria-label={t("agent:fields.teamLocale.label")} className="w-full sm:w-52 *:data-[slot=select-value]:gap-2" id="agent-team-language" loading={isTeamLocaleSaving}><SelectValue>{(value: RuntimeLocale | "default" | null) => !value ? null : value === "default" ? t("agent:fields.teamLocale.sameAsCaller") : <><Flag region={runtimeLocaleRegion(value)} /><span className="truncate">{t(`common:callerLanguage.${value}`)}</span></>}</SelectValue></SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="default">{t("agent:fields.teamLocale.sameAsCaller")}</SelectItem>
                      {runtimeLocales.map((code) => <SelectItem key={code} value={code}><Flag region={runtimeLocaleRegion(code)} />{t(`common:callerLanguage.${code}`)}</SelectItem>)}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              )}
            </ItemActions>
          </Item>

          <Item className={settingRowClassName} variant="default">
            <ItemContent>
              <ItemTitle>{t("agent:fields.timezone.label")}</ItemTitle>
              <ItemDescription>{t("agent:fields.timezone.hint")}</ItemDescription>
            </ItemContent>
            <ItemActions className="w-full min-w-0 sm:w-auto">
              {isLoadingConfiguration ? (
                <Skeleton className="h-10 w-full rounded-md sm:w-56" />
              ) : (
                <Combobox
                  disabled={isTimezoneSaving || !timezone || !canManage}
                  isItemEqualToValue={(item: TimeZoneOption, value: TimeZoneOption) => item.id === value.id}
                  items={timeZoneItems}
                  itemToStringLabel={(zone: TimeZoneOption) => zone.label}
                  onValueChange={(zone: TimeZoneOption | null) => { if (zone && zone.id !== timezone) void saveTimezone(zone.id); }}
                  value={timeZoneGroups.flatMap((group) => group.zones).find((zone) => zone.id === timezone) ?? null}
                >
                  <ComboboxTrigger aria-label={t("agent:fields.timezone.label")} className={COMBOBOX_TRIGGER_CLASS} id="agent-timezone" loading={isTimezoneSaving}>
                    <span className="min-w-0 flex-1 truncate text-left"><ComboboxValue /></span>
                  </ComboboxTrigger>
                  <ComboboxContent className="min-w-(--anchor-width)">
                    <ComboboxSearch clearSearchLabel={t("common:accessibility.clearSearch")} placeholder={t("agent:fields.timezone.search")} />
                    <ComboboxEmpty>{t("agent:fields.timezone.noResults")}</ComboboxEmpty>
                    <ComboboxList>
                      {(group: TimeZoneItemGroup) => (
                        <ComboboxGroup items={group.items} key={group.value}>
                          {group.label ? <ComboboxLabel>{group.label}</ComboboxLabel> : null}
                          <ComboboxCollection>{(zone: TimeZoneOption) => <ComboboxItem key={zone.id} value={zone}>{zone.label}</ComboboxItem>}</ComboboxCollection>
                        </ComboboxGroup>
                      )}
                    </ComboboxList>
                  </ComboboxContent>
                </Combobox>
              )}
            </ItemActions>
          </Item>

          <Item className={settingRowClassName} variant="default">
            <ItemContent>
              <ItemTitle>{t("agent:fields.currency.label")}</ItemTitle>
              <ItemDescription>{t("agent:fields.currency.hint")}</ItemDescription>
            </ItemContent>
            <ItemActions className="w-full min-w-0 sm:w-auto">
              {isLoadingConfiguration ? (
                <Skeleton className="h-10 w-full rounded-md sm:w-56" />
              ) : (
                <Combobox
                  disabled={isCurrencySaving || !currency || !canManage}
                  isItemEqualToValue={(item: CurrencyOption, value: CurrencyOption) => item.id === value.id}
                  items={currencyItems}
                  itemToStringLabel={(option: CurrencyOption) => option.label}
                  onValueChange={(option: CurrencyOption | null) => { if (option && option.id !== currency) void saveCurrency(option.id); }}
                  value={currencyItems.find((option) => option.id === currency) ?? null}
                >
                  <ComboboxTrigger aria-label={t("agent:fields.currency.label")} className={COMBOBOX_TRIGGER_CLASS} id="agent-currency" loading={isCurrencySaving}>
                    <span className="flex min-w-0 flex-1 items-center gap-2.5 text-left"><ComboboxValue>{(option: CurrencyOption | null) => option ? <><Flag region={currencyRegion(option.id)} /><span className="truncate">{option.label}</span></> : null}</ComboboxValue></span>
                  </ComboboxTrigger>
                  <ComboboxContent className="min-w-(--anchor-width)">
                    <ComboboxSearch clearSearchLabel={t("common:accessibility.clearSearch")} placeholder={t("agent:fields.currency.search")} />
                    <ComboboxEmpty>{t("agent:fields.currency.noResults")}</ComboboxEmpty>
                    <ComboboxList>{(option: CurrencyOption) => <ComboboxItem key={option.id} value={option}><Flag region={currencyRegion(option.id)} />{option.label}</ComboboxItem>}</ComboboxList>
                  </ComboboxContent>
                </Combobox>
              )}
            </ItemActions>
          </Item>
          <BusinessHoursSection businessId={businessId} canManage={canManage} />
        </Surface>
      </section>
    </div>
  );
}
