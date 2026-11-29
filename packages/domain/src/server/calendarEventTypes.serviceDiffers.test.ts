import { describe, expect, it } from "vitest";

import type { services } from "@lobbystack/db";

import { serviceDiffers } from "./calendarEventTypes";

const service = { id: "service", businessId: "business", name: "Product demo", slug: "product-demo", description: "A tour.", durationMinutes: 30, active: true, priceType: "fixed", priceMinor: 5_000, priceMaxMinor: null, meetingLink: true, calendarConnectionId: "connection", calendarEventTypeId: "42", syncSource: "calendar" } as unknown as typeof services.$inferSelect;
const fields = { name: "Product demo", durationMinutes: 30, meetingLink: true, calendarConnectionId: "connection", calendarEventTypeId: "42", syncSource: "calendar" as const };

describe("serviceDiffers", () => {
  it("is false for a service that already matches its event type, whatever the event type leaves out", () => {
    expect(serviceDiffers(service, fields)).toBe(false);
  });

  it("is true for a changed field, another event type, or a service the calendar turned off", () => {
    expect(serviceDiffers(service, { ...fields, durationMinutes: 45 })).toBe(true);
    expect(serviceDiffers(service, { ...fields, description: "A longer tour." })).toBe(true);
    expect(serviceDiffers(service, { ...fields, priceType: "fixed", priceMinor: 6_000, priceMaxMinor: null })).toBe(true);
    expect(serviceDiffers(service, { ...fields, calendarEventTypeId: "43" })).toBe(true);
    expect(serviceDiffers({ ...service, active: false, calendarTurnedOff: true }, fields)).toBe(true);
  });

  it("is false for a matching service the owner turned off, so the sync leaves it off", () => {
    expect(serviceDiffers({ ...service, active: false, calendarTurnedOff: false }, fields)).toBe(false);
  });
});
