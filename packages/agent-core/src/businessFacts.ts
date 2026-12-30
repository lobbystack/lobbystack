import { formatServicePrice, type BusinessContextSnapshot } from "@lobbystack/shared";
import { DateTime } from "luxon";

// Snapshot facts in the words the agent speaks them. The hours and
// services tools, their direct answers on calls, and GPT-Live's own
// instructions all read from here, so a caller hears the same thing from each.

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function formatMinutes(minutes: number): string {
  return DateTime.fromObject({ hour: Math.floor(minutes / 60), minute: minutes % 60 }).toFormat("h:mm a");
}

/**
 * One line per weekday, Sunday first: "Monday: 9:00 AM to 5:00 PM" or "Saturday: closed". A day that runs
 * midnight to midnight reads as `allDay`, "open 24 hours" by default, instead of "12:00 AM to 12:00 AM".
 */
export function weeklyHours(snapshot: Pick<BusinessContextSnapshot, "hours">, { allDay = "open 24 hours" }: { allDay?: string } = {}): string[] {
  return DAY_NAMES.map((day, index) => {
    const windows = snapshot.hours.filter((window) => window.dayOfWeek === index);
    if (windows.length === 1 && windows[0]!.openMinutes === 0 && windows[0]!.closeMinutes === 1440) return `${day}: ${allDay}`;
    return `${day}: ${windows.length ? windows.map((window) => `${formatMinutes(window.openMinutes)} to ${formatMinutes(window.closeMinutes)}`).join(", ") : "closed"}`;
  });
}

export type UpcomingClosure = { from: string; to: string; reason?: string | undefined };

export function upcomingClosures(snapshot: Pick<BusinessContextSnapshot, "closures">, now: DateTime): UpcomingClosure[] {
  return snapshot.closures
    .filter((closure) => DateTime.fromISO(closure.endsAt) > now)
    .map((closure) => ({ from: closure.startsAt, to: closure.endsAt, reason: closure.reason }));
}

/** "Dec 24, 9:00 AM to Dec 26, 9:00 AM (Holidays)" in the business's timezone. */
export function describeClosure(closure: UpcomingClosure, timezone: string): string {
  const format = (iso: string) => DateTime.fromISO(iso).setZone(timezone).toFormat("LLL d, h:mm a");
  return `${format(closure.from)} to ${format(closure.to)}${closure.reason ? ` (${closure.reason})` : ""}`;
}

// New businesses start with a profile like "Acme uses LobbyStack to answer
// calls." (older ones: "...to handle calls and SMS."). It says nothing about
// the business, and GPT-Live would repeat it, so callers never hear it.
const PLACEHOLDER_PROFILE = /\buses LobbyStack to (?:answer calls|handle calls and SMS)\.?$/i;

/** The business profile, which the snapshot keeps as its summary, or undefined while it's still the placeholder. */
export function businessProfile(snapshot: Pick<BusinessContextSnapshot, "summary">): string | undefined {
  const profile = snapshot.summary?.trim();
  return profile && !PLACEHOLDER_PROFILE.test(profile) ? profile : undefined;
}

export type ServiceFact = { name: string; durationMinutes: number | null; bookable: boolean; price?: string; description?: string };

export function serviceFacts(snapshot: Pick<BusinessContextSnapshot, "services">): ServiceFact[] {
  return snapshot.services.map((service) => {
    const bookable = service.bookable !== false;
    return {
      name: service.name,
      durationMinutes: bookable ? service.durationMinutes : null,
      bookable,
      ...(service.price ? { price: formatServicePrice(service.price) } : {}),
      ...(service.description ? { description: service.description } : {}),
    };
  });
}

/**
 * One line per service or price-only item. When the list would run past
 * maxChars, descriptions go from the last item up until it fits, so the first
 * items keep theirs. Names, durations, bookable status and prices always stay.
 */
export function describeServices(services: ServiceFact[], maxChars = Number.POSITIVE_INFINITY): string {
  const line = (service: ServiceFact, withDescription: boolean) => {
    const details = service.bookable
      ? [service.durationMinutes != null ? `${service.durationMinutes} min` : undefined, service.price].filter(Boolean)
      : [service.price, "price only, not bookable"].filter(Boolean);
    return `- ${service.name} (${details.join(", ")})${withDescription && service.description ? `: ${service.description.trim()}` : ""}`;
  };
  const lines = services.map((service) => line(service, true));
  let length = lines.join("\n").length;
  for (let index = lines.length - 1; index >= 0 && length > maxChars; index -= 1) {
    const short = line(services[index]!, false);
    length -= lines[index]!.length - short.length;
    lines[index] = short;
  }
  return lines.join("\n");
}
