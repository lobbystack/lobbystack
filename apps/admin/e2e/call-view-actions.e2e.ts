import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { and, eq } from "drizzle-orm";
import { businessHours, businesses, businessMemberships, calls, contacts, conversations, createDatabaseClient, notifications, services, staff, users, withBusinessTransaction } from "@lobbystack/db";
import { bookAppointment, createVoiceFollowUpTask, recordUnansweredQuestion, setTransferState } from "@lobbystack/domain";
import translations from "../public/locales/en/calls.json" with { type: "json" };

import { migrator, removeFixtures, signUp } from "./fixtures/full-stack";

const phone = "+15145550191";

test("the call page lists what the agent did on the call, and an empty state for a call where it did nothing", async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  const fixtures = migrator(); const worker = createDatabaseClient("lobbystack_worker"); const auth = createDatabaseClient("lobbystack_auth"); const businessId = randomUUID();
  const context = await browser.newContext({ locale: "en" });
  const page = await context.newPage();
  let email: string | undefined;
  try {
    const operator = await signUp(page, testInfo, "call-view-actions");
    email = operator.email;
    const { serviceId, busyCall, quietCall } = await withBusinessTransaction(worker.db, { businessId, actorType: "worker" }, async (tx) => {
      await tx.insert(businesses).values({ id: businessId, slug: `call-view-actions-${businessId}`, name: "Salon Javor", timezone: "UTC", businessType: "salon", onboardingStage: "complete", deploymentMode: "self_hosted_standard" });
      await tx.insert(businessMemberships).values({ businessId, userId: operator.userId, role: "business_owner", status: "active" });
      await tx.insert(staff).values({ businessId, name: "Sam", timezone: "UTC" });
      const [service] = await tx.insert(services).values({ businessId, name: "Haircut", slug: "haircut", durationMinutes: 30 }).returning({ id: services.id });
      await tx.insert(businessHours).values(Array.from({ length: 7 }, (_, dayOfWeek) => ({ businessId, dayOfWeek, openMinutes: 0, closeMinutes: 1439 })));
      const [contact] = await tx.insert(contacts).values({ businessId, name: "Camille Roy", phone }).returning({ id: contacts.id });
      const call = async () => {
        const [conversation] = await tx.insert(conversations).values({ businessId, contactId: contact!.id, channel: "voice" }).returning({ id: conversations.id });
        return (await tx.insert(calls).values({ businessId, contactId: contact!.id, conversationId: conversation!.id, providerCallId: randomUUID(), transport: "pstn", status: "completed", startedAt: new Date(Date.now() - 180_000), endedAt: new Date() }).returning({ id: calls.id }))[0]!.id;
      };
      return { serviceId: service!.id, busyCall: await call(), quietCall: await call() };
    });
    await auth.db.update(users).set({ activeBusinessId: businessId }).where(eq(users.id, operator.userId));

    // The agent's own writes on the call, as the worker makes them.
    const startsAt = new Date(Date.now() + 3 * 86_400_000);
    startsAt.setUTCHours(14, 0, 0, 0);
    const { appointmentId } = await bookAppointment({ db: worker.db }, { businessId, serviceId, startsAt: startsAt.toISOString(), timezone: "UTC", contactPhone: phone, sourceChannel: "voice", smsConsent: "agreed", callId: busyCall });
    await createVoiceFollowUpTask({ db: worker.db }, { businessId, callId: busyCall, callerName: "Camille Roy", callbackPhone: phone, message: "Wants a colour consultation." });
    await recordUnansweredQuestion({ db: worker.db }, { businessId, callId: busyCall, channel: "voice", question: "Do you sell gift cards?" });
    await setTransferState({ db: worker.db }, { businessId, callId: busyCall, transferState: "completed" });
    await withBusinessTransaction(worker.db, { businessId, actorType: "worker" }, async (tx) => {
      await tx.update(notifications).set({ status: "delivered" }).where(and(eq(notifications.businessId, businessId), eq(notifications.relatedId, appointmentId), eq(notifications.kind, "booking_confirmation")));
    });

    await page.goto(`${baseURL}/inbox?call=${busyCall}`);
    const actions = page.locator("section", { has: page.getByRole("heading", { name: translations.detail.actions.title }) });
    const items = actions.getByRole("listitem");
    await expect(items).toHaveCount(5);
    await expect(items.filter({ hasText: translations.detail.actions.appointment.booked.replace("{{service}}", "Haircut") })).toHaveCount(1);
    await expect(items.filter({ hasText: translations.detail.actions.message })).toContainText(translations.detail.actions.followUpStatus.open);
    await expect(items.filter({ hasText: translations.detail.actions.text.booking_confirmation })).toContainText(translations.detail.actions.textStatus.delivered);
    await expect(items.filter({ hasText: translations.detail.actions.question })).toContainText("Do you sell gift cards?");
    await expect(items.filter({ hasText: translations.detail.actions.transfer })).toContainText(translations.detail.actions.transferResult.connected);
    await expect(page.getByRole("link", { name: translations.detail.actions.answerQuestion })).toHaveAttribute("href", "/business/knowledge");
    await expect(page.getByRole("link", { name: "Camille Roy", exact: true })).toHaveAttribute("href", /\/contacts\//);

    // The booking opens in the appointments page's details sheet.
    await actions.getByRole("button", { name: translations.detail.actions.viewAppointment }).click();
    await expect(page.getByRole("dialog").getByText("Haircut").first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.goto(`${baseURL}/inbox?call=${quietCall}`);
    await expect(page.getByText(translations.detail.actions.empty, { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: translations.detail.actions.title })).toBeVisible();
  } finally {
    await context.close();
    await removeFixtures(fixtures, { emails: email ? [email] : [], businessIds: [businessId] });
    await Promise.all([auth.pool.end(), worker.pool.end(), fixtures.pool.end()]);
  }
});
