import { expect, test } from "@playwright/test";
import { and, eq } from "drizzle-orm";

import { appointments, calendarConnections, contacts, services } from "@lobbystack/db";
import { bookForCaller } from "@lobbystack/domain";

import { migrator, removeFixtures, setPlan, signUpOwner, type Migrator } from "../fixtures/full-stack";
import { CALENDLY_EVENT_TYPE, startThirdParties, type ThirdParties } from "../fixtures/third-parties";
import settings from "../../public/locales/en/settings.json" with { type: "json" };

// A Calendly event type becomes a linked service, through the real OAuth
// redirect and the worker's reconcile, against the fake Calendly. A website
// caller books one of its slots with only an email, and the booking reaches
// Calendly with that email as the invitee, so Calendly confirms it.

const prefix = "calendar-event-types";
let thirdParties: ThirdParties;
let database: Migrator;

test.use({ timezoneId: "UTC" });
test.beforeAll(async () => { thirdParties = await startThirdParties(); database = migrator(); });
test.afterAll(async () => { await thirdParties.close(); await database.pool.end(); });

/** A Tuesday at least a week out, at an hour UTC. */
function nextTuesdayAt(hour: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + 7 + ((2 - date.getUTCDay() + 7) % 7));
  date.setUTCHours(hour, 0, 0, 0);
  return date.toISOString();
}

test("a Calendly event type becomes a service, and a website caller books its slot with only an email", async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    thirdParties.calendly.plan = "paid";
    thirdParties.calendly.bookingRefusal = null;
    // Inside the fake's two-week window, and outside any opening hours the business has: the calendar decides.
    thirdParties.calendly.slots = [nextTuesdayAt(6), nextTuesdayAt(21)];
    const owner = await signUpOwner(database, page, testInfo, prefix);
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    await setPlan(database, owner.businessId, "starter");

    await page.goto("/business/integrations");
    const card = page.locator("li").filter({ has: page.getByRole("heading", { name: settings.integrations.cards.calendly.title, exact: true }) });
    await card.getByRole("button", { name: settings.integrations.actions.connect, exact: true }).click();
    await expect(page).toHaveURL(/\/business\/integrations\?calendar=calendly&status=success/, { timeout: 30_000 });

    // The reconcile brings the event type in as a linked service with its slots, without a calendar picked.
    const linked = async () => (await database.db.select({ id: services.id, name: services.name, syncSource: services.syncSource, eventTypeId: services.calendarEventTypeId, slots: services.calendarSlots }).from(services).where(and(eq(services.businessId, owner.businessId), eq(services.syncSource, "calendar"))))[0];
    await expect.poll(async () => (await linked())?.slots ?? [], { timeout: 60_000 }).toEqual(thirdParties.calendly.slots);
    expect(await linked()).toMatchObject({ name: CALENDLY_EVENT_TYPE.name, eventTypeId: CALENDLY_EVENT_TYPE.id });

    // The services page names the calendar and keeps its fields read-only.
    await page.goto("/business/services");
    const row = page.getByRole("row").filter({ hasText: CALENDLY_EVENT_TYPE.name });
    await expect(row.getByText("Calendly", { exact: true })).toBeVisible();
    await row.click();
    await expect(page.getByRole("dialog").getByRole("textbox").first()).toBeDisabled();
    await page.keyboard.press("Escape");

    // A time the event type doesn't offer can't be booked; one it offers books with only an email.
    const book = async (startsAt: string) => await bookForCaller({ db: database.db }, { businessId: owner.businessId, service: { name: CALENDLY_EVENT_TYPE.name }, startsAt, timezone: "UTC", contactEmail: "ada@example.com", contactName: "Ada Lovelace", channel: "web_voice" });
    expect(await book(nextTuesdayAt(12))).toEqual({ ok: false, reason: "taken" });
    const booked = await book(thirdParties.calendly.slots[1]!);
    expect(booked).toMatchObject({ ok: true });
    const appointmentId = (booked as { appointmentId: string }).appointmentId;
    await expect.poll(async () => (await database.db.select({ state: appointments.calendarSyncState }).from(appointments).where(eq(appointments.id, appointmentId)))[0]?.state, { timeout: 30_000 }).toBe("synced");
    expect(thirdParties.calendly.bookings.at(-1)).toMatchObject({ email: "ada@example.com", event_type: expect.stringContaining(`/event_types/${CALENDLY_EVENT_TYPE.id}`), start_time: thirdParties.calendly.slots[1]!.replace(".000Z", "Z") });
    const [contact] = await database.db.select({ email: contacts.email, phone: contacts.phone }).from(contacts).innerJoin(appointments, eq(appointments.contactId, contacts.id)).where(eq(appointments.id, appointmentId));
    expect(contact).toEqual({ email: "ada@example.com", phone: null });
    // The connection stays healthy through the import.
    expect((await database.db.select({ status: calendarConnections.status }).from(calendarConnections).where(eq(calendarConnections.businessId, owner.businessId)))[0]?.status).toBe("connected");
  } finally {
    thirdParties.calendly.slots = [];
    await removeFixtures(database, { emails, businessIds });
  }
});
