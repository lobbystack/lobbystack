import { describe, expect, it } from "vitest";

import { weeklyHours } from "./businessFacts";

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
