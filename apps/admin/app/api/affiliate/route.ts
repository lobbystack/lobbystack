import { NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";

import { affiliateAttributions, affiliateClicks, affiliateCommissions, affiliatePayoutItems, affiliatePayoutRuns, affiliateProfileStats, affiliateProfiles, inOrder, withBusinessTransaction } from "@lobbystack/db";
import { normalizeAffiliateReferralCode } from "@lobbystack/domain";
import { jsonError } from "@/lib/api-helpers";
import { signedInRoute } from "@/lib/operator-request";
import { requestBrandScope } from "@/lib/request-brand";

export const dynamic = "force-dynamic";

// The host's affiliate program stays on the host's domain, since a partner's
// businesses never get the host's marketing. The proxy answers it with a 404
// on a partner's host; this keeps a request that got past it from enrolling
// anyone there.
function offPartnerHost(request: Request): Response | null {
  return requestBrandScope(request.headers).kind === "partner" ? jsonError("Not found.", 404, "not_found") : null;
}

export const GET = signedInRoute(async ({ request, session, domain }) => offPartnerHost(request) ?? NextResponse.json(await withBusinessTransaction(domain.db, { userId: session.user.id, actorType: "operator" }, async (tx) => {
  let profile = (await tx.select({ id: affiliateProfiles.id, referralCode: affiliateProfiles.referralCode, status: affiliateProfiles.status, payoutEmail: affiliateProfiles.payoutEmail }).from(affiliateProfiles).where(eq(affiliateProfiles.userId, session.user.id)).limit(1))[0];
  if (!profile) {
    const preferred = session.user.name ?? session.user.email?.split("@")[0] ?? `user-${session.user.id.slice(-8)}`;
    const base = normalizeAffiliateReferralCode(preferred) || `user-${session.user.id.slice(-8)}`;
    for (let index = 0; index < 25 && !profile; index += 1) {
      const suffix = index === 0 ? "" : `-${index + 1}`;
      const candidate = `${base.slice(0, 64 - suffix.length).replace(/-+$/g, "")}${suffix}`;
      [profile] = await tx.insert(affiliateProfiles).values({ userId: session.user.id, referralCode: candidate }).onConflictDoNothing().returning({ id: affiliateProfiles.id, referralCode: affiliateProfiles.referralCode, status: affiliateProfiles.status, payoutEmail: affiliateProfiles.payoutEmail });
      if (!profile) {
        profile = (await tx.select({ id: affiliateProfiles.id, referralCode: affiliateProfiles.referralCode, status: affiliateProfiles.status, payoutEmail: affiliateProfiles.payoutEmail }).from(affiliateProfiles).where(eq(affiliateProfiles.userId, session.user.id)).limit(1))[0];
      }
    }
    if (profile) await tx.insert(affiliateProfileStats).values({ affiliateProfileId: profile.id }).onConflictDoNothing();
  }
  if (!profile) throw new Error("Affiliate profile could not be created.");
  const siteUrl = (process.env.SITE_URL ?? process.env.NEXT_PUBLIC_SITE_URL ?? process.env.APP_BASE_URL ?? "https://app.lobbystack.com").replace(/\/$/, "");

  const [stats, clicks, attributions, commissions, payouts] = await inOrder([
    () => tx.select({ clickCount: affiliateProfileStats.clickCount, referralCount: affiliateProfileStats.referralCount, conversionCount: affiliateProfileStats.conversionCount, pendingCommissionCents: affiliateProfileStats.pendingCommissionCents, paidCommissionCents: affiliateProfileStats.paidCommissionCents }).from(affiliateProfileStats).where(eq(affiliateProfileStats.affiliateProfileId, profile.id)).limit(1),
    () => tx.select({ clickedAt: affiliateClicks.clickedAt, sourceUrl: affiliateClicks.sourceUrl }).from(affiliateClicks).where(eq(affiliateClicks.affiliateProfileId, profile.id)).orderBy(desc(affiliateClicks.clickedAt)).limit(20),
    () => tx.select({ businessId: affiliateAttributions.businessId, referralCode: affiliateAttributions.referralCode, source: affiliateAttributions.source, attributedAt: affiliateAttributions.attributedAt }).from(affiliateAttributions).where(eq(affiliateAttributions.affiliateProfileId, profile.id)).orderBy(desc(affiliateAttributions.attributedAt)).limit(20),
    () => tx.select({ sourceKey: affiliateCommissions.sourceKey, amountCents: affiliateCommissions.amountCents, commissionCents: affiliateCommissions.commissionCents, currency: affiliateCommissions.currency, status: affiliateCommissions.status, payoutState: affiliateCommissions.payoutState, occurredAt: affiliateCommissions.occurredAt, clearsAt: affiliateCommissions.clearsAt }).from(affiliateCommissions).where(eq(affiliateCommissions.affiliateProfileId, profile.id)).orderBy(desc(affiliateCommissions.occurredAt)).limit(50),
    () => tx.select({ periodKey: affiliatePayoutRuns.periodKey, status: affiliatePayoutItems.status, amountCents: affiliatePayoutItems.amountCents, currency: affiliatePayoutItems.currency, paidAt: affiliatePayoutItems.paidAt, externalReference: affiliatePayoutItems.externalReference }).from(affiliatePayoutItems).innerJoin(affiliatePayoutRuns, eq(affiliatePayoutRuns.id, affiliatePayoutItems.payoutRunId)).where(eq(affiliatePayoutItems.affiliateProfileId, profile.id)).orderBy(desc(affiliatePayoutItems.createdAt)).limit(20),
  ]);

  return { profile: { ...profile, referralLink: `${siteUrl}/signup?via=${encodeURIComponent(profile.referralCode)}` }, stats: stats[0] ?? { clickCount: 0, referralCount: 0, conversionCount: 0, pendingCommissionCents: 0, paidCommissionCents: 0 }, clicks, attributions, commissions, payouts };
})));

export const PATCH = signedInRoute(async ({ request, session, body, domain }) => {
  const refused = offPartnerHost(request);
  if (refused) return refused;
  const payoutEmail = typeof body.payoutEmail === "string" ? body.payoutEmail.trim().toLowerCase() : "";
  if (!payoutEmail || !/^[^\s@]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(payoutEmail)) {
    return jsonError("A valid payout email is required.", 400);
  }
  return NextResponse.json(await withBusinessTransaction(domain.db, { userId: session.user.id, actorType: "operator" }, async (tx) => {
    const [profile] = await tx.update(affiliateProfiles).set({ payoutEmail, updatedAt: new Date() }).where(eq(affiliateProfiles.userId, session.user.id)).returning({ id: affiliateProfiles.id, payoutEmail: affiliateProfiles.payoutEmail });
    if (!profile) return { profile: null };
    return { profile };
  }));
});
