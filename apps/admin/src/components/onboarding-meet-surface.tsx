"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { defaultAgentVoice, normalizeAgentVoice, normalizeRuntimeLocale, resolveOnboardingRoute, runtimeLocales, type AgentVoice, type RuntimeLocale } from "@lobbystack/shared";
import { useRouter } from "next/navigation";
import { useTranslation } from "react-i18next";

import { LiveUpgradePlanProvider } from "@/components/live-upgrade-plan-provider";
import { useTelemetry } from "@/components/product-analytics";
import { TestPanel } from "@/components/test-window";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MeetFormSkeleton, TestPanelSkeleton } from "@/components/loading-skeletons";
import { Textarea } from "@/components/ui/textarea";
import { useUpgradePlanDialogOpener } from "@/components/upgrade-plan-dialog-context";
import { VoiceDialog, voiceName, useVoicePreview, useVoiceDescription } from "@/components/voice-dialog";
import { isWebsiteImportRunning, type WebsiteImportSummary } from "@/components/website-import-progress";
import { useActiveBusiness } from "@/hooks/use-active-business";
import { useBrowserCalls } from "@/hooks/use-browser-calls";
import { getSafeOnboardingErrorMessage } from "@/lib/onboarding-errors";
import { Flag } from "@/components/flag";
import { runtimeLocaleRegion } from "@/lib/country-flag";
import { requestJson } from "@/lib/request-json";

type Agent = { business: { defaultLocale: string } | null; profile: { name: string; greeting: string; voice: string } | null };
type Change = { name?: string; greeting?: string; voice?: AgentVoice; locale?: RuntimeLocale };
type KnowledgeDocument = { id: string; sourceType?: string; websiteImport?: WebsiteImportSummary | null };

/** The last screen: the operator tests the agent on the left and adjusts it on the right. */
export function OnboardingMeetSurface() {
  return <LiveUpgradePlanProvider><MeetAgent /></LiveUpgradePlanProvider>;
}

function MeetAgent() {
  const { t } = useTranslation("onboarding");
  const { t: tAgent } = useTranslation("agent");
  const router = useRouter();
  const telemetry = useTelemetry();
  const queryClient = useQueryClient();
  const { business } = useActiveBusiness();
  const businessId = business?.businessId;
  const openPlans = useUpgradePlanDialogOpener();
  const browserCalls = useBrowserCalls(businessId);
  const agent = useQuery({ queryKey: ["onboarding-agent", businessId], queryFn: () => requestJson<Agent>("/api/agent"), enabled: Boolean(businessId) });
  // An import still running can set the language and with it the default greeting.
  const knowledge = useQuery({
    queryKey: ["onboarding-knowledge", businessId],
    queryFn: () => requestJson<{ documents: KnowledgeDocument[] }>(`/api/knowledge?businessId=${encodeURIComponent(businessId!)}`),
    enabled: Boolean(businessId),
    retry: false,
    refetchInterval: (query) => query.state.data?.documents?.some((document) => isWebsiteImportRunning(document.websiteImport)) ? 2000 : false,
  });
  const importing = knowledge.data?.documents.some((document) => isWebsiteImportRunning(document.websiteImport));
  const hasWebsite = knowledge.data?.documents.some((document) => document.sourceType === "website" || Boolean(document.websiteImport)) ?? false;
  const wasImporting = useRef(false);
  useEffect(() => {
    if (wasImporting.current && importing === false) void queryClient.invalidateQueries({ queryKey: ["onboarding-agent", businessId] });
    wasImporting.current = Boolean(importing);
  }, [businessId, importing, queryClient]);

  const viewedBusinessIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!businessId || browserCalls === undefined || (!knowledge.isSuccess && !knowledge.isError)) return;
    if (viewedBusinessIdRef.current === businessId) return;
    viewedBusinessIdRef.current = businessId;
    telemetry.track("web.onboarding.meet_viewed", {
      businessId,
      browserCallsAvailable: browserCalls,
      hasWebsite,
    });
  }, [browserCalls, businessId, hasWebsite, knowledge.isError, knowledge.isSuccess, telemetry]);

  const profile = agent.data?.profile;
  const savedLocale = normalizeRuntimeLocale(agent.data?.business?.defaultLocale);
  // Typed text wins over what the server sends back; everything else follows the server.
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [greetingDraft, setGreetingDraft] = useState<string | null>(null);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [hasTested, setHasTested] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const markTested = useCallback(() => setHasTested(true), []);
  const name = nameDraft ?? profile?.name ?? "";
  const greeting = greetingDraft ?? profile?.greeting ?? "";
  const voice = profile ? normalizeAgentVoice(profile.voice) : defaultAgentVoice(savedLocale);
  const voicePreview = useVoicePreview(savedLocale);
  const describeVoice = useVoiceDescription();
  const showVoice = browserCalls !== false;
  const starterPrompts = [t("meet.prompts.services"), t("meet.prompts.hours"), t("meet.prompts.booking")];

  const save = useMutation({
    mutationFn: async (change: Change) => await requestJson("/api/agent", { method: "PATCH", body: JSON.stringify(change) }),
    onSuccess: async (_result, change) => {
      if (change.name !== undefined) setNameDraft(null);
      if (change.greeting !== undefined) setGreetingDraft(null);
      await queryClient.invalidateQueries({ queryKey: ["onboarding-agent", businessId] });
      if (change.locale !== undefined) await queryClient.invalidateQueries({ queryKey: ["businesses"] });
    },
    onError: (cause) => setError(getSafeOnboardingErrorMessage(cause, t, "meet.saveFailed")),
    meta: { inlineError: true },
  });
  const typedChange = (): Change => ({
    ...(nameDraft !== null && nameDraft.trim() && nameDraft.trim() !== profile?.name ? { name: nameDraft.trim() } : {}),
    ...(greetingDraft !== null && greetingDraft.trim() && greetingDraft.trim() !== profile?.greeting ? { greeting: greetingDraft.trim() } : {}),
  });
  // The panel on the left tests what's saved, so a field saves as soon as the operator leaves it.
  const saveTyped = () => {
    const change = typedChange();
    if (Object.keys(change).length) save.mutate(change);
  };
  // Leaving Meet your agent finishes onboarding, or, for a trial nobody pays
  // for yet, opens the plans as the last step. The server decides which.
  const finish = useMutation({
    mutationFn: async () => {
      const change = typedChange();
      if (Object.keys(change).length) await save.mutateAsync(change);
      return await requestJson<{ stage?: string }>(`/api/onboarding/stage?businessId=${encodeURIComponent(businessId!)}`, { method: "POST", body: JSON.stringify({ to: "complete" }) });
    },
    onSuccess: async (result) => {
      if (businessId) telemetry.track("web.onboarding.meet_completed", { businessId });
      await queryClient.invalidateQueries({ queryKey: ["businesses"] });
      router.replace(result.stage === "choose_plan" ? resolveOnboardingRoute("choose_plan") : "/");
      router.refresh();
    },
    onError: (cause) => setError(getSafeOnboardingErrorMessage(cause, t, "meet.finishFailed")),
    meta: { inlineError: true },
  });

  return (
    <div className="grid w-full items-start gap-6 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,0.9fr)]">
      <div className="flex h-[32rem] flex-col rounded-2xl border border-border bg-card p-5 shadow-sm lg:h-[36rem]">
        {business ? (
          <TestPanel
            businessId={business.businessId}
            businessSlug={business.slug}
            chatHeroTitle={t("meet.chatTitle")}
            onCallEnded={markTested}
            onTestInteraction={markTested}
            onUpgrade={openPlans && !business.partnerAccessLevel ? openPlans : undefined}
            startButtonEmphasis={hasTested ? "default" : "primary"}
            startButtonLabel={t("meet.startTestCall")}
            starterPrompts={starterPrompts}
            surface="onboarding_meet"
          />
        ) : <TestPanelSkeleton />}
      </div>
      <div className="flex flex-col gap-4">
        <div className="rounded-xl border border-border/60 bg-muted/20 p-4">
          <p className="mb-3 type-label text-muted-foreground">{t("meet.customize")}</p>
          {profile ? (
            <FieldGroup className="gap-3">
              <Field>
                <FieldLabel htmlFor="meet-name">{t("meet.name")}</FieldLabel>
                <Input id="meet-name" maxLength={80} onBlur={saveTyped} onChange={(event) => setNameDraft(event.target.value)} placeholder={tAgent("fields.name.placeholder")} value={name} />
              </Field>
              {showVoice ? (
                <Field>
                  <FieldLabel htmlFor="meet-voice">{tAgent("fields.voice.label")}</FieldLabel>
                  <div className="flex h-10 items-center justify-between gap-3 rounded-xl border border-border bg-background pr-1 pl-3 shadow-xs">
                    <span className="min-w-0 truncate type-body">{tAgent("fields.voice.summary", { voice: voiceName(voice), traits: describeVoice(voice) })}</span>
                    <Button id="meet-voice" onClick={() => setVoiceOpen(true)} size="sm" type="button" variant="outline">{tAgent("fields.voice.change")}</Button>
                  </div>
                </Field>
              ) : null}
              <Field>
                <FieldLabel htmlFor="meet-greeting">{t("meet.greeting")}</FieldLabel>
                <Textarea aria-describedby="meet-greeting-notice" className="min-h-24" id="meet-greeting" onBlur={saveTyped} onChange={(event) => setGreetingDraft(event.target.value)} placeholder={tAgent("fields.greeting.placeholder")} value={greeting} />
                <FieldDescription id="meet-greeting-notice">{t("meet.greetingNotice")}</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="meet-language">{t("meet.language")}</FieldLabel>
                <Select items={runtimeLocales.map((code) => ({ value: code, label: t(`common:callerLanguage.${code}`) }))} onValueChange={(value) => { if (value && value !== savedLocale) save.mutate({ locale: value as RuntimeLocale }); }} value={savedLocale}>
                  <SelectTrigger className="w-full *:data-[slot=select-value]:gap-2" id="meet-language"><SelectValue>{(value: RuntimeLocale | null) => value ? <><Flag region={runtimeLocaleRegion(value)} /><span className="truncate">{t(`common:callerLanguage.${value}`)}</span></> : null}</SelectValue></SelectTrigger>
                  <SelectContent><SelectGroup>{runtimeLocales.map((code) => <SelectItem key={code} value={code}><Flag region={runtimeLocaleRegion(code)} />{t(`common:callerLanguage.${code}`)}</SelectItem>)}</SelectGroup></SelectContent>
                </Select>
              </Field>
            </FieldGroup>
          ) : <MeetFormSkeleton labels={{ name: t("meet.name"), voice: tAgent("fields.voice.label"), greeting: t("meet.greeting"), greetingNotice: t("meet.greetingNotice"), language: t("meet.language") }} showVoice={showVoice} />}
        </div>
        {error ? <FieldError>{error}</FieldError> : null}
        <Button className="w-full" disabled={!business || !profile || !greeting.trim() || !name.trim()} loading={finish.isPending} loadingLabel={t("meet.finishing")} onClick={() => { setError(null); finish.mutate(); }} type="button" variant={hasTested ? "default" : "outline"}>
          {business && !business.partnerAccessLevel ? t("meet.choosePlan") : t("meet.finish")}
        </Button>
      </div>
      {showVoice ? <VoiceDialog current={voice} onOpenChange={setVoiceOpen} onSave={async (next) => { try { await save.mutateAsync({ voice: next }); return true; } catch { return false; } }} open={voiceOpen} preview={voicePreview} saving={save.isPending} /> : null}
    </div>
  );
}
