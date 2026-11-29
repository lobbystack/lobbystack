/** The calendar providers a business can connect. */
export const CALENDAR_PROVIDERS = ["google", "calcom", "calendly"] as const;
export type CalendarProviderName = (typeof CALENDAR_PROVIDERS)[number];

export function isCalendarProviderName(value: unknown): value is CalendarProviderName {
  return typeof value === "string" && (CALENDAR_PROVIDERS as readonly string[]).includes(value);
}

/** How people see each provider named, in the API, the dashboard and errors. */
export const CALENDAR_PROVIDER_LABELS: Record<CalendarProviderName, string> = { google: "Google Calendar", calcom: "Cal.com", calendly: "Calendly" };

/** The provider's display name, or its stored name when it isn't one LobbyStack knows. */
export function calendarProviderLabel(provider: string): string {
  return isCalendarProviderName(provider) ? CALENDAR_PROVIDER_LABELS[provider] : provider;
}

/** A calendar a connection could write to. For Cal.com and Calendly it's an event type. */
export type CalendarListEntry = { id: string; summary: string; primary: boolean; accessRole?: string; /** Why the provider won't take appointments here, for a calendar that reads as read-only. */ unwritableReason?: string };

export type CalendarBusyBlock = { startsAt: string; endsAt: string; externalEventId?: string };

/**
 * Bookings people changed in the calendar itself: the ones they cancelled, and where the ones they moved went.
 * `videoLinks` lists the live bookings that have a video link, which can arrive after the booking does.
 */
export type CalendarBookingChanges = { cancelled: string[]; moved: Array<{ eventId: string; toEventId: string; startsAt: string; endsAt: string }>; videoLinks?: Array<{ eventId: string; videoUrl: string }> };

/**
 * The person an appointment is for. Providers that book on someone's behalf use it; Google ignores it.
 * With an email, Cal.com and Calendly book them as the attendee and send their own confirmation and link.
 */
export type CalendarAttendee = { name?: string | null; phone?: string | null; email?: string | null };

/**
 * A kind of meeting people book on Cal.com or Calendly. LobbyStack keeps a
 * service for each, linked to it, and books that service as this event type.
 */
export type CalendarEventType = {
  id: string;
  title: string;
  lengthInMinutes: number;
  description?: string | null;
  /** In the currency's smallest unit; null when the event type is free or sets no price. */
  price?: { amountMinor: number; currency: string } | null;
  /** Every location is a video call or a link, so the booker needs the link the provider sends. */
  videoOnly: boolean;
  /** Hidden from the booking page: Cal.com's hidden, Calendly's secret. A caller isn't offered it. */
  hidden?: boolean;
};

export type CalendarEventWrite = {
  accessToken: string;
  /** Google's calendar, or the event type a booking provider books, which a linked service names. */
  calendarId: string;
  eventId?: string;
  clientEventId?: string;
  title: string;
  startsAt: string;
  endsAt: string;
  description?: string;
  appointmentId?: string;
  timezone?: string;
  attendee?: CalendarAttendee;
};

/** What the worker and the dashboard need from a calendar provider, once a connection has tokens. */
export interface CalendarProvider {
  refreshAccessToken(input: { refreshToken: string }): Promise<{ accessToken: string; expiresIn: number; refreshToken?: string }>;
  listCalendars(input: { accessToken: string }): Promise<CalendarListEntry[]>;
  getBusyBlocks(input: { accessToken: string; calendarId: string; startsAt: string; endsAt: string }): Promise<CalendarBusyBlock[]>;
  /** `videoUrl` is the booking's link for joining a video call, from a provider that makes one. */
  upsertEvent(input: CalendarEventWrite): Promise<{ externalEventId: string; videoUrl?: string | null }>;
  /** `keepEventId` names a booking the appointment still holds, which a provider that looks bookings up must leave alone. */
  deleteEvent(input: { accessToken: string; calendarId: string; eventId: string; appointmentId?: string; keepEventId?: string }): Promise<void>;
  /** A booking provider's event types, which become linked services. */
  listEventTypes?(input: { accessToken: string }): Promise<CalendarEventType[]>;
  /** The start times, as ISO instants, the provider would let someone book of an event type between two instants. */
  listSlots?(input: { accessToken: string; eventTypeId: string; startsAt: string; endsAt: string }): Promise<string[]>;
}
