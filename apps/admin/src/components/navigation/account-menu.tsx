"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import type { BillingPermissions } from "@/components/billing-past-due-banner";
import { useBusinessCan } from "@/components/business-capabilities-provider";
import { DashboardFeedbackDialog } from "@/components/dashboard-feedback-widget";
import { NavUser, type NavUserProps } from "@/components/nav-user";
import { useOpenUpgradePlanDialog } from "@/components/upgrade-plan-dialog-context";
import { useActiveBusiness } from "@/hooks/use-active-business";
import { useSignOut } from "@/hooks/use-sign-out";
import { requestJson } from "@/lib/request-json";

export type NavigationUser = { email: string; name: string };

/**
 * Ends the person's open of a partner's business, as they go back to the
 * console or sign out, and the business's audit log records it. The tab reads
 * when its open began once, as it loads, so leaving here doesn't end a newer
 * open another tab started. A tab closed without either leaves the open to
 * expire. Undefined outside a partner's business.
 */
export function useLeavePartnerBusiness(): (() => Promise<void>) | undefined {
  const { business } = useActiveBusiness();
  const visiting = business?.via === "partner" ? business.businessId : null;
  const visit = useQuery({ queryKey: ["partner-visit", visiting], enabled: Boolean(visiting), staleTime: Infinity, gcTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false, queryFn: () => requestJson<{ openedAt: string | null }>(`/api/partner/businesses/leave?businessId=${encodeURIComponent(visiting!)}`) });
  if (!visiting) return undefined;
  return async () => {
    if (!visit.data?.openedAt) return;
    await fetch("/api/partner/businesses/leave", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ businessId: visiting, openedAt: visit.data.openedAt }), keepalive: true }).catch(() => undefined);
  };
}

/**
 * What the account menu does, for the sidebar's menu and the phone menu: an
 * upgrade when the plan allows one, and leaving a partner's business as the
 * person signs out.
 */
export function useAccountMenu(): Omit<NavUserProps, "user" | "onFeedback"> {
  const openUpgradePlanDialog = useOpenUpgradePlanDialog();
  const signOut = useSignOut();
  const { business } = useActiveBusiness();
  const can = useBusinessCan();
  const billing = useQuery({ queryKey: ["billing", business?.businessId], enabled: Boolean(business?.businessId) && can("billing"), queryFn: () => requestJson<{ account: { plan: string | null } | null; permissions: BillingPermissions; availableCheckoutPlans: Array<"starter" | "pro">; availableCheckoutIntervals: Record<"starter" | "pro", string[]> }>(`/api/billing?businessId=${encodeURIComponent(business!.businessId)}`) });
  const showUpgradeToPro = can("billing") && billing.data?.permissions.hasCheckoutAccess === true && (billing.data.account?.plan ?? "free_cloud") === "free_cloud" && (billing.data.availableCheckoutPlans ?? []).some(plan => billing.data?.availableCheckoutIntervals[plan].length);
  const leave = useLeavePartnerBusiness();
  return { onSignOut: () => void (leave ? leave() : Promise.resolve()).then(() => signOut()), onUpgradeToPro: openUpgradePlanDialog, showUpgradeToPro };
}

/**
 * The person's own menu: their account, feedback, the Help Center, the
 * affiliate program, the theme, an upgrade and signing out.
 */
export function AccountMenu({ user }: { user: NavigationUser }) {
  const actions = useAccountMenu();
  const { business } = useActiveBusiness();
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  return <>
    <NavUser {...actions} onFeedback={() => setFeedbackOpen(true)} user={user} />
    <DashboardFeedbackDialog businessId={business?.businessId} onOpenChange={setFeedbackOpen} open={feedbackOpen} />
  </>;
}
