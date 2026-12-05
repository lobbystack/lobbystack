import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { businesses, enqueueOutbox, numberWaitlist, phoneNumbers, withBusinessTransaction } from "@lobbystack/db";
import { carrierConfigured, numbersCarrierFor, telephonyRoutes } from "@lobbystack/providers/telephony/config";
import { HOST_EMAIL_BRAND, isBlockedCountry, normalizeInterfaceLocale } from "@lobbystack/shared";

import { appBaseUrl } from "./appBaseUrl";
import type { DomainContext } from "./context";
import { greetingName } from "./emailGreeting";
import { businessGetsHostEmails } from "./hostEmails";
import { numberRegistrationCountries } from "./numberRegistrationCountries";
import { numberCountries } from "./numberTrials";

// An owner in a country without numbers can join the number waitlist on the
// number step (joinNumberWaitlist). Once the deployment sells numbers there,
// the hourly number trial sweep emails them once, in their dashboard language.

/**
 * The countries where the number step offers a number on this deployment: the
 * countries it sells numbers in, with or without a trial, and the countries
 * where a business registers with the carrier for its own. A country counts
 * only once the carrier TELEPHONY_NUMBERS routes it to has credentials, since
 * the number step's search fails without them. A blocked country never
 * counts, whatever the settings say.
 */
export function numberWaitlistOpenCountries(env: NodeJS.ProcessEnv = process.env): string[] {
  const routes = telephonyRoutes(env);
  return [...new Set<string>([...numberCountries(env), ...numberRegistrationCountries(env)])]
    .filter((country) => !isBlockedCountry(country) && carrierConfigured(numbersCarrierFor(routes, country), env));
}

/** Where the email's button lands: the agent's phone page, which opens the number step. */
function numberWaitlistUrl(): string {
  return `${appBaseUrl()}/agents/primary/channels/phone`;
}

/** The outbox dedupe key of a waitlist entry's email, which holds for good. */
export function numberWaitlistEmailDedupeKey(waitlistId: string): string {
  return `number-waitlist:${waitlistId}:email`;
}

type PendingContact = { waitlist_id: string; country_code: string; email: string; name: string | null; preferred_locale: string; unsubscribed: boolean };

/**
 * Queues the waitlist email for each of the business's entries whose country
 * opened, and marks the entry so it goes out once. Only a direct, active cloud
 * business with no number gets one, and only for a person still its owner or
 * admin who gets marketing emails. A workspace locked to one country hears
 * only about that one. An entry that doesn't qualify yet stays pending, so a
 * country opened later, or a person who subscribes again, still gets it.
 * Returns how many emails it queued.
 */
export async function queueNumberWaitlistEmails(context: DomainContext, input: { businessId: string; now?: Date; env?: NodeJS.ProcessEnv }): Promise<number> {
  const open = new Set(numberWaitlistOpenCountries(input.env));
  if (!open.size) return 0;
  const now = input.now ?? new Date();
  return await withBusinessTransaction(context.db, { businessId: input.businessId, actorType: "worker" }, async (tx) => {
    // Cheap first: most businesses have no entry waiting.
    const waiting = await tx.select({ id: numberWaitlist.id }).from(numberWaitlist).where(and(eq(numberWaitlist.businessId, input.businessId), isNull(numberWaitlist.notifiedAt))).limit(1);
    if (!waiting.length) return 0;
    if (!await businessGetsHostEmails(tx, input.businessId)) return 0;
    const [business] = await tx.select({ deploymentMode: businesses.deploymentMode, status: businesses.status, numberCountry: businesses.numberCountry }).from(businesses).where(eq(businesses.id, input.businessId)).limit(1);
    // A self-hosted install buys its own numbers and gets no email from the host.
    if (!business || business.deploymentMode !== "cloud" || business.status !== "active") return 0;
    const [number] = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(eq(phoneNumbers.businessId, input.businessId), inArray(phoneNumbers.status, ["active", "provisioning"]))).limit(1);
    if (number) return 0;
    const contacts = (await tx.execute<PendingContact>(sql`select waitlist_id, country_code, email, name, preferred_locale, unsubscribed from app.pending_number_waitlist_contacts(${input.businessId}::uuid)`)).rows;
    let queued = 0;
    for (const contact of contacts) {
      const countryCode = contact.country_code.toUpperCase();
      if (!open.has(countryCode)) continue;
      // The number step offers a country-locked workspace numbers from its own country only.
      if (business.numberCountry && business.numberCountry.toUpperCase() !== countryCode) continue;
      if (contact.unsubscribed) continue;
      const claimed = await tx.update(numberWaitlist).set({ notifiedAt: now, updatedAt: now }).where(and(eq(numberWaitlist.id, contact.waitlist_id), isNull(numberWaitlist.notifiedAt))).returning({ id: numberWaitlist.id });
      if (!claimed.length) continue;
      await enqueueOutbox(tx, {
        topic: "email.send",
        businessId: input.businessId,
        aggregateType: "number_waitlist",
        aggregateId: contact.waitlist_id,
        dedupeKey: numberWaitlistEmailDedupeKey(contact.waitlist_id),
        payload: {
          template: "number_waitlist",
          to: contact.email,
          variables: { locale: normalizeInterfaceLocale(contact.preferred_locale) ?? "en", firstName: greetingName(contact.name, contact.email), countryCode, url: numberWaitlistUrl() },
          brand: HOST_EMAIL_BRAND,
          replyTo: null,
        },
      });
      queued += 1;
    }
    return queued;
  });
}
