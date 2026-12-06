// OpenAI's server-controls guide: each attach replays the last 3 seconds of
// sideband events, and replayed events keep their original event_id, so the
// worker skips an event_id it already handled. Reflected audio has no
// event_id and is never skipped.

/** Far more events than the 3-second replay window holds. */
const EVENT_IDS_PER_SESSION = 1_024;
/** Sessions this process attached to most recently, finished ones included, so a later attach to one still knows its events. */
const SESSIONS = 128;

/** The most recent event IDs a session's controllers handled, up to a cap; the oldest go first. */
export class RecentEventIds {
  private readonly ids = new Set<string>();

  constructor(private readonly cap = EVENT_IDS_PER_SESSION) {}

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): void {
    this.ids.add(id);
    if (this.ids.size > this.cap) this.ids.delete(this.ids.values().next().value!);
  }
}

/** Each session's RecentEventIds, shared by every controller this process starts for it. */
export class SessionEventIds {
  private readonly sessions = new Map<string, RecentEventIds>();

  constructor(private readonly cap = SESSIONS, private readonly perSession = EVENT_IDS_PER_SESSION) {}

  for(sessionId: string): RecentEventIds {
    const ids = this.sessions.get(sessionId) ?? new RecentEventIds(this.perSession);
    // Moved to the end, so the sessions attached to longest ago go first.
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, ids);
    if (this.sessions.size > this.cap) this.sessions.delete(this.sessions.keys().next().value!);
    return ids;
  }
}
