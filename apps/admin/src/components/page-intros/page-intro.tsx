"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslation } from "react-i18next";
import { Check, ExternalLink } from "lucide-react";
import type { PageIntroId } from "@lobbystack/shared";

import { useBranding } from "@/components/branding-provider";
import { useTelemetry } from "@/components/product-analytics";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { helpCenterUrl } from "@/lib/help-center";
import { isTestCallActive } from "@/lib/test-window";
import { PAGE_INTROS } from "./pages";
import { dismissalForReason, shouldShowPageIntro, type PageIntroDismissal } from "./page-intro-rules";
import { usePageIntros } from "./page-intros-provider";

/**
 * The card a page opens with the first time a person visits it. Each page
 * mounts one with its id; the dashboard shell decides whether it shows.
 */
export function PageIntro({ page, actions }: { page: PageIntroId; actions?: (dismiss: (method: PageIntroDismissal) => void) => ReactNode }) {
  const intros = usePageIntros();
  const pathname = usePathname() ?? "";
  const telemetry = useTelemetry();
  const [open, setOpen] = useState(false);
  const seen = intros?.seen ?? null;
  const firstPageView = intros?.firstPageView ?? false;
  const shownThisVisit = intros?.shownThisVisit ?? null;
  const onePerVisit = intros?.onePerVisit ?? true;
  const claim = intros?.claim;
  const businessId = intros?.businessId ?? null;
  const partnerId = intros?.partnerId ?? null;

  useEffect(() => {
    if (open || !claim) return;
    const show = shouldShowPageIntro(page, { seen, shownThisVisit, onePerVisit, firstPageView, onboarding: pathname.startsWith("/onboarding"), testCallActive: isTestCallActive() });
    // A second effect run for the same card, as React's strict mode makes, finds it claimed and open already.
    if (!show || shownThisVisit === page || !claim(page)) return;
    setOpen(true);
    telemetry.track("web.page.intro_shown", { ...(partnerId ? { partnerId } : { businessId }), pageId: page });
  }, [businessId, claim, firstPageView, onePerVisit, open, page, partnerId, pathname, seen, shownThisVisit, telemetry]);

  if (!intros) return null;

  const dismiss = (method: PageIntroDismissal) => {
    setOpen(false);
    intros.markSeen(page);
    telemetry.track("web.page.intro_dismissed", { ...(partnerId ? { partnerId } : { businessId }), pageId: page, method });
  };

  return (
    <Dialog open={open} onOpenChange={(next, details) => { if (!next) dismiss(dismissalForReason(details?.reason)); }}>
      {open ? <PageIntroCard actions={actions} onDismiss={dismiss} page={page} /> : null}
    </Dialog>
  );
}

/** The card itself: the page's picture, its title, three or four lines and the two ways out. */
export function PageIntroCard({ page, onDismiss, actions }: { page: PageIntroId; onDismiss: (method: PageIntroDismissal) => void; actions?: ((dismiss: (method: PageIntroDismissal) => void) => ReactNode) | undefined }) {
  const { t, i18n } = useTranslation("intros");
  // A partner's businesses never get the host's Help Center, but the partner's own team does in its console.
  const { partner } = useBranding();
  const { guide, lines, Illustration, partnerConsole } = PAGE_INTROS[page];
  const guideHref = partner && !partnerConsole ? null : helpCenterUrl(guide, i18n.resolvedLanguage ?? i18n.language);
  return (
    <DialogContent
      size="sm"
      data-page-intro={page}
      className="max-h-[calc(100svh-2rem)] gap-0 overflow-x-hidden overflow-y-auto p-0 motion-safe:data-open:slide-in-from-bottom-4 motion-safe:data-open:duration-300 motion-reduce:animate-none"
      overlayClassName="motion-reduce:animate-none"
    >
      <Illustration />
      <div className="flex flex-col gap-5 p-6">
        <DialogTitle className="text-center type-section-title text-balance">{t(`pages.${page}.title`)}</DialogTitle>
        <ul className="flex flex-col gap-3">
          {lines.map(({ key, icon: Icon }) => (
            <li className="flex items-start gap-3 type-body" key={key}>
              <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-foreground" />
              <span className="text-muted-foreground">{t(`pages.${page}.${key}`)}</span>
            </li>
          ))}
        </ul>
        {actions ? (
          <div className="flex flex-col gap-2 pt-1">{actions(onDismiss)}</div>
        ) : (
          <div className="flex flex-col gap-2 pt-1">
            <Button className="w-full" onClick={() => onDismiss("get_started")}><Check data-icon="inline-start" />{t("actions.getStarted")}</Button>
            {guideHref ? (
              <Button className="w-full" variant="ghost" render={<Link href={guideHref} rel="noreferrer" target="_blank" />} nativeButton={false} role="link" onClick={() => onDismiss("guide")}>
                {t("actions.readGuide")}<ExternalLink data-icon="inline-end" />
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </DialogContent>
  );
}
