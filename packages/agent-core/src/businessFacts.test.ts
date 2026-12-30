import { describe, expect, it } from "vitest";

import { describeServices, serviceFacts, weeklyHours } from "./businessFacts";

describe("weeklyHours", () => {
  it("says a day that runs midnight to midnight is open 24 hours, and leaves the other days as they are", () => {
    const hours = [
      { dayOfWeek: 0, openMinutes: 0, closeMinutes: 1440 },
      { dayOfWeek: 1, openMinutes: 540, closeMinutes: 1020 },
      { dayOfWeek: 5, openMinutes: 1080, closeMinutes: 1440 },
      { dayOfWeek: 6, openMinutes: 0, closeMinutes: 720 },
    ];
    expect(weeklyHours({ hours })).toEqual([
      "Sunday: open 24 hours",
      "Monday: 9:00 AM to 5:00 PM",
      "Tuesday: closed",
      "Wednesday: closed",
      "Thursday: closed",
      "Friday: 6:00 PM to 12:00 AM",
      "Saturday: 12:00 AM to 12:00 PM",
    ]);
  });

  it("names a whole day in the words it's given", () => {
    expect(weeklyHours({ hours: [{ dayOfWeek: 2, openMinutes: 0, closeMinutes: 1440 }] }, { allDay: "all day" })[2]).toBe("Tuesday: all day");
  });
});

describe("describeServices", () => {
  it("writes a price-only item without a duration and marks it not bookable", () => {
    const facts = serviceFacts({
      services: [
        { id: "svc-1", name: "Oil change", durationMinutes: 45, bookable: true, price: { type: "fixed", amountMinor: 8_900, currency: "USD" }, description: "Synthetic oil and filter." },
        { id: "svc-2", name: "Brake pads", durationMinutes: null, bookable: false, price: { type: "from", amountMinor: 12_000, currency: "USD" }, description: "Front ceramic set." },
        { id: "svc-3", name: "After-hours call-out fee", durationMinutes: null, bookable: false },
      ],
    });
    expect(facts).toEqual([
      { name: "Oil change", durationMinutes: 45, bookable: true, price: "USD 89", description: "Synthetic oil and filter." },
      { name: "Brake pads", durationMinutes: null, bookable: false, price: "from USD 120", description: "Front ceramic set." },
      { name: "After-hours call-out fee", durationMinutes: null, bookable: false },
    ]);
    expect(describeServices(facts)).toBe([
      "- Oil change (45 min, USD 89): Synthetic oil and filter.",
      "- Brake pads (from USD 120, price only, not bookable): Front ceramic set.",
      "- After-hours call-out fee (price only, not bookable)",
    ].join("\n"));
  });

  it("drops descriptions from the end under maxChars while keeping the price and not-bookable marker", () => {
    const facts = serviceFacts({
      services: [
        { id: "svc-1", name: "Oil change", durationMinutes: 45, bookable: true, price: { type: "fixed", amountMinor: 8_900, currency: "USD" }, description: "Synthetic oil." },
        { id: "svc-2", name: "Brake pads", durationMinutes: null, bookable: false, price: { type: "fixed", amountMinor: 12_000, currency: "USD" }, description: "Long description that pushes past the limit." },
      ],
    });
    expect(describeServices(facts, 120)).toBe([
      "- Oil change (45 min, USD 89): Synthetic oil.",
      "- Brake pads (USD 120, price only, not bookable)",
    ].join("\n"));
  });
});
