"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { resolveOnboardingRoute } from "@lobbystack/shared";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useActiveBusiness } from "@/hooks/use-active-business";
import { NumberCountrySelect, onboardingCityOrderApi, PhoneNumberChooser, phoneNumberChooserApi, type CityOrder } from "./phone-number-chooser";
import { OnboardingPlanSurface } from "./onboarding-plan-surface";
import { OnboardingNumberCountryFallback } from "./onboarding-number-country-fallback";
import { normalizeOnboardingPhoneCountry, type SupportedOnboardingPhoneCountry } from "@/lib/phone";
import { getSafeOnboardingErrorMessage } from "@/lib/onboarding-errors";
import { requestJson } from "@/lib/request-json";
import { useStepNavigation } from "@/lib/use-step-navigation";
import { useTelemetry } from "@/components/product-analytics";
import { PhoneNumberChooserSkeleton } from "./loading-skeletons";
import { TrialPhoneVerification } from "./trial-phone-verification";
import { FieldError } from "./ui/field";
import { Button } from "./ui/button";
import { currentRegistration, NumberRegistrationPanel, useNumberRegistrations } from "./number-registration";
import { useOnboardingTitle } from "./onboarding-title";

const onboardingNumbers = phoneNumberChooserApi(false);
const onboardingCityOrder = onboardingCityOrderApi();

// One line per refusal, from the number step's pre-check or the search
// itself. A refusal never says why: the plans, or no number here at all.
const REFUSAL_KEYS: Record<string, string> = {
  number_trial_unavailable: "number.planRequired",
  dedicated_number_requires_paid_plan: "number.planRequired",
  email_verification_required: "number.refusals.emailVerification",
  number_country_unavailable: "number.countryUnavailable",
};

// No plan gets a number here, so the step shows the line alone.
const NO_PLAN_REFUSALS = new Set(["number_country_unavailable"]);

/**
 * countryLocked: numbers come only from suggestedCountry, the country of the
 * browser's time zone, so the step shows it and offers no other. A partner
 * member setting up one of the partner's businesses still picks one.
 */
type NumberOutlook = { trialRefusal: string | null; countries: string[]; cityCountries?: string[]; suggestedCountry: string | null; numberRequired?: boolean; countryLocked?: boolean; trialPhoneRequired?: boolean; registrationCountries?: string[] };

function errorCode(error: unknown): string | undefined {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

/**
 * The country the owner is in, beside the paid plans a refused trial shows.
 * It lists the countries we sell numbers in, starting on the one the
 * business's time zone points to, or on none. Other country opens the way on
 * without a number.
 */
function RefusedCountryPicker({ countries, initial, onOther }: { countries: readonly string[]; initial: string | null; onOther: () => void }) {
  const { t } = useTranslation("onboarding");
  const [value, setValue] = useState<SupportedOnboardingPhoneCountry | null>(initial && countries.includes(initial) ? normalizeOnboardingPhoneCountry(initial) : null);
  return (
    <div className="flex items-center gap-3">
      <label className="type-body-muted" htmlFor="number-refused-country">{t("number.country.label")}</label>
      <NumberCountrySelect countries={countries} id="number-refused-country" onChange={setValue} otherCountry={{ label: t("number.country.other"), onSelect: onOther }} placeholder={t("number.country.placeholder")} value={value} />
    </div>
  );
}

export function OnboardingNumberSurface() {
  const { t } = useTranslation("onboarding");
  const { t: tSettings } = useTranslation("settings");
  const router = useRouter();
  const telemetry = useTelemetry();
  const [claiming, setClaiming] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // The way on without a number: undefined until the owner picks or goes back,
  // so a time zone in a country without numbers opens it at the start.
  const [countryFallback, setCountryFallback] = useState<{ country: string | null } | null | undefined>(undefined);
  const trackedRefusal = useRef<string | null>(null);
  const { business } = useActiveBusiness();
  const phones = useQuery({ queryKey: ["onboarding-primary-number", business?.businessId], refetchInterval: query => query.state.data?.activeClaim ? 1000 : false, enabled: Boolean(business), queryFn: () => requestJson<{ activeClaim?: { id: string; status: string; awaitingCarrier?: boolean } | null; phoneNumbers: Array<{ id: string; e164: string; reclaimScheduledAt: string | null }> }>(`/api/phone-numbers?businessId=${encodeURIComponent(business!.businessId)}`) });
  // Where we sell numbers, and whether a trial is still possible or which plan is needed.
  const outlook = useQuery({ queryKey: ["onboarding-number-countries", business?.businessId], enabled: Boolean(business), queryFn: () => requestJson<NumberOutlook>(`/api/onboarding/numbers?businessId=${encodeURIComponent(business!.businessId)}`) });
  // A trial number keeps its release date hidden, so any active number is the one to call.
  const primary = phones.data?.phoneNumbers[0];
  // Past the number already, as someone who bought a plan from a later step is, the owner returns to where they were.
  const stage = business?.onboardingStage;
  const returnTo = stage === "complete" ? "/" : stage === "attribution" || stage === "meet" || stage === "choose_plan" ? resolveOnboardingRoute(stage) : null;
  // The attribution question follows, with or without a number.
  const afterNumber = returnTo ?? "/onboarding/attribution";
  const withoutNumber = afterNumber;
  // Only a self-hosted install, which has no trial to guard, can go on without a number from anywhere.
  // Someone past the step, as from Home, can always leave the picker, on every screen that offers the skip.
  const skipAllowed = outlook.data?.numberRequired === false;
  const countryLocked = outlook.data?.countryLocked === true;
  const refusalCode = refusal ?? outlook.data?.trialRefusal ?? null;
  // The refusal stays here with the plans. A trial that needs the mobile first goes back to the phone form.
  const refetchOutlook = outlook.refetch;
  const refuse = useCallback((error: unknown) => {
    const code = errorCode(error);
    if (code === "phone_verification_required") { void refetchOutlook(); return; }
    if (code && Object.hasOwn(REFUSAL_KEYS, code)) setRefusal(code);
  }, [refetchOutlook]);
  useEffect(() => {
    if (!business || !refusalCode || trackedRefusal.current === refusalCode) return;
    trackedRefusal.current = refusalCode;
    telemetry.track("web.onboarding.number_unavailable", { businessId: business.businessId, code: refusalCode });
  }, [business, refusalCode, telemetry]);
  // Every search the chooser makes, the first or by area code or city, can refuse.
  const chooser = useMemo(() => ({
    ...onboardingNumbers,
    getInitialNumberSuggestion: async (args: Parameters<typeof onboardingNumbers.getInitialNumberSuggestion>[0]) => {
      try { return await onboardingNumbers.getInitialNumberSuggestion(args); } catch (error) {
        refuse(error);
        throw error;
      }
    },
    searchAvailableNumbers: async (args: Parameters<typeof onboardingNumbers.searchAvailableNumbers>[0]) => {
      try { return await onboardingNumbers.searchAvailableNumbers(args); } catch (error) {
        refuse(error);
        throw error;
      }
    },
  }), [refuse]);
  const claimNumber = useCallback<typeof onboardingNumbers.claimNumber>(async (args) => {
    setClaiming(true);
    try { return await onboardingNumbers.claimNumber(args); } catch (error) {
      refuse(error);
      throw error;
    } finally { setClaiming(false); }
  }, [refuse]);
  const getErrorMessage = useCallback((error: unknown, fallback: string) => getSafeOnboardingErrorMessage(error, t, fallback), [t]);
  const registrations = useNumberRegistrations(outlook.data?.registrationCountries?.length ? business?.businessId : undefined);
  // The skip moves the stage on, so the cached workspace learns it before the
  // next step loads, and the button keeps its spinner until that step shows.
  const queryClient = useQueryClient();
  const { navigate, navigating } = useStepNavigation();
  const leaveWithoutNumber = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ["businesses"] });
    navigate(withoutNumber);
  }, [navigate, queryClient, withoutNumber]);
  const skip = useMutation({ mutationFn: () => requestJson(`/api/onboarding/phone-numbers/skip?businessId=${encodeURIComponent(business!.businessId)}`, { method: "POST" }), onSuccess: leaveWithoutNumber, meta: { inlineError: true } });
  const skipping = skip.isPending || navigating;

  // Meet your agent shows the number to call, so a number moves straight on.
  useEffect(() => {
    if (primary) router.replace(afterNumber);
  }, [afterNumber, primary, router]);

  // An order the carrier accepted and is still checking, such as Zadarma's review of documents, takes days. The owner
  // moves on to the next step meanwhile, and the number joins the business when it goes live.
  const moveOn = useMutation({
    mutationFn: () => requestJson(`/api/onboarding/stage?businessId=${encodeURIComponent(business!.businessId)}`, { method: "POST", body: JSON.stringify({ to: "attribution" }) }),
    onSuccess: () => router.replace(afterNumber),
  });
  const awaitingCarrier = Boolean(phones.data?.activeClaim?.awaitingCarrier);
  const movedOn = useRef(false);
  // The owner goes on with setup while the carrier activates the number, and the worker emails them when it's live.
  const leaveWhileOnOrder = useCallback(() => {
    if (movedOn.current) return;
    movedOn.current = true;
    toast.success(t("number.onOrder"));
    moveOn.mutate();
  }, [moveOn, t]);
  useEffect(() => {
    if (!awaitingCarrier || claiming || !business) return;
    leaveWhileOnOrder();
  }, [awaitingCarrier, business, claiming, leaveWhileOnOrder]);
  const cityOrder = useMemo<CityOrder | undefined>(() => outlook.data?.cityCountries?.length ? {
    countries: outlook.data.cityCountries,
    loadCities: onboardingCityOrder.loadCities,
    // Held like a claim, so the picker stays while the order is placed and the claim shows in the list of numbers.
    orderCity: async (args) => {
      setClaiming(true);
      try { return await onboardingCityOrder.orderCity(args); } catch (error) {
        refuse(error);
        throw error;
      } finally { setClaiming(false); }
    },
    labels: { header: t("number.city.header"), select: t("number.select"), empty: t("number.city.empty"), failed: t("number.city.failed") },
  } : undefined, [outlook.data?.cityCountries, refuse, t]);
  // The fallback opens on its own when no country has numbers here, or when
  // the business's time zone points to a country without them.
  const countries = outlook.data?.countries ?? [];
  const suggested = outlook.data?.suggestedCountry ?? null;
  const suggestedWithoutNumbers = suggested && !countries.includes(suggested) ? suggested : null;
  // The chooser lists the countries we sell numbers in, or only the account's own when its numbers are locked to it.
  const chooserCountries = countryLocked ? countries.filter((country) => country === suggested) : countries;
  const openFallback = countryFallback === undefined ? (suggestedWithoutNumbers ? { country: suggestedWithoutNumbers } : null) : countryFallback;
  // Where the regulator wants the business on the paperwork, it sends its documents instead of picking a number.
  const registrationCountry = business && countryLocked && suggested && outlook.data?.registrationCountries?.includes(suggested) ? suggested : null;
  const registration = currentRegistration(registrations.data?.registrations, registrationCountry);
  const showsCountryFallback = Boolean(outlook.data) && !registrationCountry && (countries.length === 0 || openFallback !== null);
  // The plans a refusal shows below, unless the documents or the way on without a number come first.
  const showsPlans = Boolean(refusalCode && !NO_PLAN_REFUSALS.has(refusalCode) && !(business && registrationCountry && registration) && !(business && showsCountryFallback));
  // While the step asks for the mobile, or offers the plans, the page's title says so.
  useOnboardingTitle(business && outlook.data?.trialPhoneRequired && !refusalCode && !showsCountryFallback ? "verifyPhone.title" : showsPlans ? "plan.title" : null);
  if (!phones.data || (!claiming && phones.data.activeClaim) || outlook.isLoading || primary || moveOn.isPending) return <div className="mx-auto w-full max-w-lg"><PhoneNumberChooserSkeleton labels={{ country: t("number.countryLabel"), areaCode: t("number.areaCodeLabel"), search: t("number.search"), phoneNumber: t("number.tableHeaders.phoneNumber") }} /></div>;
  // Ahead of the way on without a number, which a time zone there would open.
  if (refusalCode && NO_PLAN_REFUSALS.has(refusalCode)) {
    return (
      <div className="flex flex-col items-center gap-3">
        <p className="text-center type-body-muted">{t(REFUSAL_KEYS[refusalCode]!)}</p>
        {business && (skipAllowed || returnTo) ? <button className="type-title text-muted-foreground underline underline-offset-4 hover:text-foreground disabled:opacity-50" disabled={skipping} onClick={() => skip.mutate()} type="button">{skipping ? t("number.skipping") : t("number.skipLater")}</button> : null}
        {skip.isError ? <FieldError>{t("number.skipFailed")}</FieldError> : null}
      </div>
    );
  }
  // The documents come after every free trial's checks: a trial that needs the mobile verifies it first, and a refused one gets the plans below.
  if (business && registrationCountry && (registration || (!refusalCode && !outlook.data?.trialPhoneRequired))) {
    return (
      <div className="mx-auto flex w-full max-w-lg flex-col gap-6">
        <NumberRegistrationPanel businessId={business.businessId} countryCode={registrationCountry} onRefused={() => void outlook.refetch()} />
        {registration?.status === "in_review" ? <Button className="w-full" onClick={() => router.replace(withoutNumber)}>{tSettings("phoneNumber.registration.continue")}</Button> : null}
      </div>
    );
  }
  if (business && showsCountryFallback) return <OnboardingNumberCountryFallback businessId={business.businessId} countryLocked={countryLocked} initialCountry={openFallback?.country ?? suggested} numberCountries={countries} onBack={countries.length && !countryLocked ? () => setCountryFallback(null) : null} leaving={navigating} onSkipped={leaveWithoutNumber} />;
  if (refusalCode) {
    return (
      <div className="flex flex-col gap-6">
        <p className="text-center type-body-muted">{t(REFUSAL_KEYS[refusalCode] ?? "number.planRequired")}</p>
        <OnboardingPlanSurface variant="paid" />
        {business ? <div className="flex flex-col items-center gap-3">
          {countryLocked ? null : <RefusedCountryPicker countries={countries} initial={suggested} onOther={() => setCountryFallback({ country: null })} />}
          {skipAllowed || returnTo ? <button className="type-title text-muted-foreground underline underline-offset-4 hover:text-foreground disabled:opacity-50" disabled={skipping || claiming} onClick={() => skip.mutate()} type="button">{skipping ? t("number.skipping") : t("number.skipLater")}</button> : null}
          {skip.isError ? <FieldError>{t("number.skipFailed")}</FieldError> : null}
        </div> : null}
      </div>
    );
  }
  // A free trial needs the owner's mobile, verified by text, before the search.
  if (business && outlook.data?.trialPhoneRequired) {
    return (
      <div className="mx-auto flex w-full max-w-sm flex-col gap-6">
        <TrialPhoneVerification businessId={business.businessId} onVerified={async ({ countryCode }) => { telemetry.track("web.onboarding.phone_verified", { businessId: business.businessId, countryCode }); await outlook.refetch(); }} />
      </div>
    );
  }
  return <div className="mx-auto flex w-full max-w-lg flex-col gap-6">
    {business ? <PhoneNumberChooser businessId={business.businessId} getInitialNumberSuggestion={chooser.getInitialNumberSuggestion} searchAvailableNumbers={chooser.searchAvailableNumbers} claimNumber={claimNumber} getErrorMessage={getErrorMessage} onClaimStarted={(number) => { telemetry.track("web.onboarding.number_claim_started", { businessId: business.businessId, countryCode: number.selectionContext.countryCode, selectionMode: number.selectionContext.mode, numberKind: number.kind }); }} onClaimCompleted={(number) => { telemetry.track("web.onboarding.number_claim_completed", { businessId: business.businessId, countryCode: number.selectionContext.countryCode, selectionMode: number.selectionContext.mode, numberKind: number.kind }); }} onClaimed={() => { setClaiming(false); void phones.refetch(); }} countries={chooserCountries} otherCountry={countryLocked ? undefined : { label: t("number.country.other"), onSelect: () => setCountryFallback({ country: null }) }} labels={{ countryLabel: t("number.countryLabel"), areaCodeLabel: t("number.areaCodeLabel"), areaCodePlaceholder: t("number.areaCodePlaceholder"), search: t("number.search"), searching: t("number.searching"), phoneNumberHeader: t("number.tableHeaders.phoneNumber"), select: t("number.select"), loadMore: t("number.loadMore"), empty: t("number.empty"), loadFailed: "number.loadFailed", searchFailed: "number.searchFailed", claimFailed: "number.claimFailed", unavailable: t("number.unavailable") }} cityOrder={cityOrder} onOrderPending={leaveWhileOnOrder} /> : null}
    {business && (skipAllowed || returnTo) ? <button className="mx-auto type-title text-muted-foreground underline underline-offset-4 hover:text-foreground disabled:opacity-50" disabled={skipping || claiming} onClick={() => skip.mutate()} type="button">{skipping ? t("number.skipping") : t("number.skipLater")}</button> : null}
    {skip.isError ? <FieldError>{t("number.skipFailed")}</FieldError> : null}
  </div>;
}
