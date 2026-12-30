"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { useConsolePartner } from "@/components/partner-shell-context";
import { useTelemetry } from "@/components/product-analytics";
import { ProgressRing, StepMarker } from "@/components/setup-guide-parts";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { useIsMobile } from "@/hooks/use-mobile";
import { requestJson } from "@/lib/request-json";

export type PartnerSetupStepId = "brand" | "demo" | "payments" | "package" | "business" | "tier";
type StepStatus = "complete" | "skipped" | "needs setup";
export type PartnerSetupGuideData = { steps: Array<{ id: PartnerSetupStepId; status: StepStatus }>; skippedSteps: PartnerSetupStepId[]; ownerJoined: boolean };

export const partnerSetupQueryKey = (partnerId: string) => ["partner-setup", partnerId] as const;

/** Reads the guide again, after a page sets up something one of its steps counts. */
export function refreshPartnerSetup(queryClient: QueryClient, partnerId: string): void {
  void queryClient.invalidateQueries({ queryKey: partnerSetupQueryKey(partnerId) });
}

/** The console page each step's button opens. */
const STEP_PAGES: Record<PartnerSetupStepId, string> = { brand: "branding", demo: "demos", payments: "payments", package: "packages", business: "businesses", tier: "billing" };

/** Skipping payments skips the package step with it: without Stripe there's nothing to sell packages on. */
const SKIPS_WITH: Partial<Record<PartnerSetupStepId, PartnerSetupStepId[]>> = { payments: ["payments", "package"] };

/** Steps whose skip names what the partner does instead. */
const NAMED_SKIPS = new Set<PartnerSetupStepId>(["payments", "tier"]);

const done = (step: { status: StepStatus }) => step.status !== "needs setup";

/** Whether the guide starts open or minimized in this browser: open until the person minimizes it. */
function storageKey(partnerId: string): string {
  return `lobbystack:partner-setup-guide:${partnerId}`;
}

function readMinimized(partnerId: string): boolean {
  try {
    return window.localStorage.getItem(storageKey(partnerId)) === "minimized";
  } catch {
    return false;
  }
}

function writeMinimized(partnerId: string, minimized: boolean): void {
  try {
    if (minimized) window.localStorage.setItem(storageKey(partnerId), "minimized");
    else window.localStorage.removeItem(storageKey(partnerId));
  } catch {
    // A browser that keeps nothing opens the guide on each visit.
  }
}

/**
 * The console's setup guide, in the bottom corner of every page: what a new
 * partner does first, each step checked off once the partner has done it.
 * It opens the first time, stays where the person leaves it, open or
 * minimized, and disappears once every step is done or skipped. Owners and
 * admins get it; a member's guide lists no steps, so it never shows. The
 * layout hands over the guide it read with the page, so it shows at once.
 */
export function PartnerSetupGuide({ initial }: { initial: PartnerSetupGuideData | null }) {
  const { t } = useTranslation("partner");
  const partner = useConsolePartner();
  const pathname = usePathname();
  const telemetry = useTelemetry();
  const queryClient = useQueryClient();
  const isMobile = useIsMobile();
  const queryKey = partnerSetupQueryKey(partner.partnerId);
  const guide = useQuery({
    queryKey,
    queryFn: () => requestJson<PartnerSetupGuideData>(`/api/partner/setup?partnerId=${encodeURIComponent(partner.partnerId)}`),
    ...(initial ? { initialData: initial } : {}),
    // The layout just read it. Opening another page, or a page saving something, reads it again.
    staleTime: 30_000,
    enabled: partner.role !== "member",
  });
  // Each page can finish a step, so moving to another one reads the guide again.
  const firstPath = useRef(pathname);
  useEffect(() => {
    if (pathname === firstPath.current) return;
    firstPath.current = pathname;
    refreshPartnerSetup(queryClient, partner.partnerId);
  }, [partner.partnerId, pathname, queryClient]);

  // Null until the browser says how the person left it, so the guide never shows open and then shuts.
  const [minimized, setMinimized] = useState<boolean | null>(null);
  useEffect(() => { setMinimized(readMinimized(partner.partnerId)); }, [partner.partnerId]);
  const minimize = (next: boolean) => { setMinimized(next); writeMinimized(partner.partnerId, next); };

  const steps = useMemo(() => guide.data?.steps ?? [], [guide.data?.steps]);
  const completed = steps.filter(done).length;
  const finished = steps.length > 0 && completed === steps.length;
  const active = steps.find((step) => !done(step))?.id;
  // The person's own pick holds until the current step changes.
  const [picked, setPicked] = useState<{ step: PartnerSetupStepId; during: PartnerSetupStepId | undefined } | null>(null);
  const openStep = picked && picked.during === active && steps.some((step) => step.id === picked.step && !done(step)) ? picked.step : active;

  // Finishing the last step while the guide shows says so once, as Home's
  // guide does. Only the same partner's guide counts, so moving to another
  // partner whose guide is done says nothing. Skipping the whole guide hides
  // it cleanly without pretending setup finished.
  const lastGuide = useRef<{ partnerId: string; finished: boolean } | null>(null);
  const skippedAllFor = useRef<string | null>(null);
  const hasGuide = Boolean(guide.data) && steps.length > 0;
  useEffect(() => {
    if (!hasGuide) return;
    const last = lastGuide.current;
    lastGuide.current = { partnerId: partner.partnerId, finished };
    if (skippedAllFor.current === partner.partnerId) {
      skippedAllFor.current = null;
      return;
    }
    if (last?.partnerId === partner.partnerId && !last.finished && finished) toast.success(t("setupGuide.finished"));
  }, [finished, hasGuide, partner.partnerId, t]);

  // A step's skip, or every open step's for Skip setup, and the event it records once the server took it.
  const skip = useMutation({
    mutationFn: (input: { target: PartnerSetupStepId | "all"; stepIds: PartnerSetupStepId[] }) => requestJson<PartnerSetupGuideData>("/api/partner/setup", { method: "PATCH", body: JSON.stringify({ partnerId: partner.partnerId, stepIds: input.stepIds, skipped: true }) }),
    onSuccess: (next, { target, stepIds }) => {
      if (target === "all") skippedAllFor.current = partner.partnerId;
      queryClient.setQueryData(queryKey, next);
      const base = { partnerId: partner.partnerId, pathname: pathname ?? "/partner" };
      if (target === "all") telemetry.track("web.partner.setup_guide_hidden", { ...base, remaining: stepIds.length });
      else telemetry.track("web.partner.setup_step_skipped", { ...base, stepId: target });
    },
    onError: () => { toast.error(t("setupGuide.skipFailed")); },
  });
  const skipping = skip.isPending ? skip.variables?.target : undefined;

  if (!guide.data || steps.length === 0 || finished || minimized === null) return null;
  const progress = t("setupGuide.progress", { completed, total: steps.length });

  if (minimized) {
    return (
      <div className="fixed end-4 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-40 md:bottom-4">
        <Button className="h-10 bg-popover shadow-lg" onClick={() => minimize(false)} variant="outline">
          <ProgressRing completed={completed} total={steps.length} />
          <span>{t("setupGuide.title")}</span>
          <span className="text-muted-foreground tabular-nums">{progress}</span>
        </Button>
      </div>
    );
  }

  return (
    <section
      aria-labelledby="partner-setup-guide-title"
      className="fixed inset-x-2 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-40 flex max-h-[calc(100dvh-9rem)] md:max-h-[calc(100dvh-5rem)] flex-col overflow-hidden rounded-xl bg-popover text-popover-foreground shadow-lg ring-1 ring-foreground/5 sm:inset-x-auto sm:end-4 sm:w-96 md:bottom-4"
      data-slot="partner-setup-guide"
    >
      <div className="flex items-center justify-between gap-3 border-b px-5 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <ProgressRing completed={completed} total={steps.length} />
          <div className="flex min-w-0 flex-col">
            <h2 className="type-title" id="partner-setup-guide-title">{t("setupGuide.title")}</h2>
            <p className="type-body-muted tabular-nums">{progress}</p>
          </div>
        </div>
        <Button aria-label={t("setupGuide.minimize")} onClick={() => minimize(true)} size="icon-sm" variant="ghost"><ChevronDown /></Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Accordion onValueChange={(value) => { const next = value[0] as PartnerSetupStepId | undefined; if (next && steps.some((step) => step.id === next && !done(step))) setPicked({ step: next, during: active }); }} value={openStep ? [openStep] : []}>
          {steps.map((step) => {
            const finishedStep = done(step);
            const waiting = step.id === "business" && step.status === "complete" && !guide.data!.ownerJoined;
            return (
              <AccordionItem key={step.id} value={step.id}>
                <AccordionTrigger aria-disabled={finishedStep || undefined} className={finishedStep ? "cursor-default px-5 py-3 [&_[data-icon=inline-end]]:opacity-0" : "px-5 py-3"} tabIndex={finishedStep ? -1 : undefined}>
                  <span className="flex min-w-0 items-start gap-3">
                    <StepMarker className="bg-popover" completed={finishedStep} />
                    <span className="flex min-w-0 flex-col gap-0.5 pt-0.5">
                      <span className={finishedStep ? "type-body text-muted-foreground line-through decoration-muted-foreground/70" : "type-body"}>{t(`setupGuide.steps.${step.id}.title`)}</span>
                      {waiting ? <span className="type-body-muted">{t("setupGuide.ownerWaiting")}</span> : null}
                    </span>
                  </span>
                </AccordionTrigger>
                <AccordionContent aria-labelledby="" className="px-5 pb-4">
                  <div className="flex flex-col gap-3 ps-9">
                    <p className="type-body-muted">{t(`setupGuide.steps.${step.id}.description`)}</p>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <Button
                        nativeButton={false}
                        onClick={() => {
                          telemetry.track("web.partner.setup_step_opened", { partnerId: partner.partnerId, stepId: step.id, pathname: pathname ?? "/partner" });
                          // On a phone the guide covers the page it opens, so it gets out of the way.
                          if (isMobile) minimize(true);
                        }}
                        render={<Link href={`/partner/${partner.partnerId}/${STEP_PAGES[step.id]}`} />}
                        role="link"
                        size="sm"
                      >
                        {t(`setupGuide.steps.${step.id}.action`)}
                      </Button>
                      <Button className="h-auto px-0 underline underline-offset-4" disabled={skip.isPending} loading={skipping === step.id} onClick={() => skip.mutate({ target: step.id, stepIds: SKIPS_WITH[step.id] ?? [step.id] })} variant="link">
                        {NAMED_SKIPS.has(step.id) ? t(`setupGuide.steps.${step.id}.skip`) : t("setupGuide.skip")}
                      </Button>
                    </div>
                  </div>
                </AccordionContent>
              </AccordionItem>
            );
          })}
        </Accordion>
      </div>
      <div className="flex justify-end border-t px-5 py-3">
        <Button disabled={skip.isPending} loading={skipping === "all"} onClick={() => skip.mutate({ target: "all", stepIds: steps.filter((step) => !done(step)).map((step) => step.id) })} size="sm" variant="ghost">{t("setupGuide.skipAll")}</Button>
      </div>
    </section>
  );
}
