// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ANALYTICS_HANDOFF_STORAGE_KEY,
  appendAnalyticsHandoffHash,
  clearPendingAnalyticsHandoff,
  consumeAnalyticsHandoffFromLocation,
  hasPersistedIdentifiedUser,
  isValidAnalyticsDistinctId,
  isValidAnalyticsSessionId,
  readPendingAnalyticsHandoff,
  savePendingAnalyticsHandoff,
} from "./analytics-handoff";

function makeUuidV7(timestampMs: number, suffix = "000000000001"): string {
  const hex = timestampMs.toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-${suffix}`;
}

afterEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.cookie = "ph_fixture-key_posthog=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  window.history.replaceState(null, "", "/");
  vi.useRealTimers();
});

describe("analytics handoff validation", () => {
  it("accepts valid distinct IDs and rejects cookieless or malformed values", () => {
    expect(isValidAnalyticsDistinctId("01a2b359-db48-752b-8d03-9e447edb7cbb")).toBe(true);
    expect(isValidAnalyticsDistinctId("user:abc_123")).toBe(true);
    expect(isValidAnalyticsDistinctId("$posthog_cookieless")).toBe(false);
    expect(isValidAnalyticsDistinctId("")).toBe(false);
    expect(isValidAnalyticsDistinctId("has space")).toBe(false);
    expect(isValidAnalyticsDistinctId("a".repeat(129))).toBe(false);
  });

  it("validates UUIDv7 session IDs within the 24h session lifetime", () => {
    const now = Date.now();
    expect(isValidAnalyticsSessionId(makeUuidV7(now - 5_000), now)).toBe(true);
    expect(isValidAnalyticsSessionId(makeUuidV7(now + 30_000), now)).toBe(true);
    expect(isValidAnalyticsSessionId(makeUuidV7(now + 120_000), now)).toBe(false);
    expect(isValidAnalyticsSessionId(makeUuidV7(now - 25 * 60 * 60_000), now)).toBe(false);
    expect(isValidAnalyticsSessionId("550e8400-e29b-41d4-a716-446655440000", now)).toBe(false);
    expect(isValidAnalyticsSessionId("not-a-uuid", now)).toBe(false);
  });
});

describe("analytics handoff URL hash", () => {
  it("appends handoff params to http(s) links without an existing hash", () => {
    const now = Date.now();
    const handoff = { distinctID: "01a2b359-db48-752b-8d03-9e447edb7cbb", sessionID: makeUuidV7(now) };
    expect(
      appendAnalyticsHandoffHash("https://app.lobbystack.com/en/signup?plan=pro", handoff, "https://lobbystack.com/", now),
    ).toBe(`https://app.lobbystack.com/en/signup?plan=pro#ph_did=${handoff.distinctID}&ph_sid=${handoff.sessionID}`);
    expect(appendAnalyticsHandoffHash("/pricing/", handoff, "https://lobbystack.com/", now)).toBe(
      `https://lobbystack.com/pricing/#ph_did=${handoff.distinctID}&ph_sid=${handoff.sessionID}`,
    );
  });

  it("skips anchor links, non-http schemes, and invalid IDs", () => {
    const now = Date.now();
    const handoff = { distinctID: "01a2b359-db48-752b-8d03-9e447edb7cbb", sessionID: makeUuidV7(now) };
    expect(appendAnalyticsHandoffHash("/pricing/#faq", handoff, "https://lobbystack.com/", now)).toBeNull();
    expect(appendAnalyticsHandoffHash("mailto:support@lobbystack.com", handoff, "https://lobbystack.com/", now)).toBeNull();
    expect(appendAnalyticsHandoffHash("https://app.lobbystack.com/en/signup", { distinctID: "$posthog_cookieless", sessionID: handoff.sessionID }, "https://lobbystack.com/", now)).toBeNull();
  });

  it("consumes handoff params from window.location.hash and cleans the URL", () => {
    const now = Date.now();
    const did = "01a2b359-db48-752b-8d03-9e447edb7cbb";
    const sid = makeUuidV7(now);
    window.history.replaceState(null, "", `/en/signup?plan=pro#ph_did=${did}&ph_sid=${sid}`);

    expect(consumeAnalyticsHandoffFromLocation(window, now)).toEqual({ distinctID: did, sessionID: sid });
    expect(window.location.pathname).toBe("/en/signup");
    expect(window.location.search).toBe("?plan=pro");
    expect(window.location.hash).toBe("");
  });

  it("cleans malformed handoff params and returns null", () => {
    window.history.replaceState(null, "", "/en/signup#ph_did=bad%20id&ph_sid=not-a-uuid");
    expect(consumeAnalyticsHandoffFromLocation(window)).toBeNull();
    expect(window.location.hash).toBe("");
  });
});

describe("pending sessionStorage handoff", () => {
  it("persists a fresh handoff until cleared and drops expired records", () => {
    const now = Date.now();
    const handoff = { distinctID: "01a2b359-db48-752b-8d03-9e447edb7cbb", sessionID: makeUuidV7(now) };
    savePendingAnalyticsHandoff(handoff);
    expect(readPendingAnalyticsHandoff(now)).toEqual(handoff);

    clearPendingAnalyticsHandoff();
    expect(readPendingAnalyticsHandoff(now)).toBeNull();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now - 25 * 60 * 60_000);
    window.sessionStorage.setItem(
      ANALYTICS_HANDOFF_STORAGE_KEY,
      JSON.stringify({ ...handoff, createdAt: Date.now() }),
    );
    vi.useRealTimers();
    expect(readPendingAnalyticsHandoff()).toBeNull();
    expect(window.sessionStorage.getItem(ANALYTICS_HANDOFF_STORAGE_KEY)).toBeNull();
  });
});

describe("persisted identified user check", () => {
  it("detects identified state in localStorage or cookie", () => {
    expect(hasPersistedIdentifiedUser("fixture-key")).toBe(false);

    window.localStorage.setItem("ph_fixture-key_posthog", JSON.stringify({ $user_state: "anonymous" }));
    expect(hasPersistedIdentifiedUser("fixture-key")).toBe(false);

    window.localStorage.setItem("ph_fixture-key_posthog", JSON.stringify({ $user_state: "identified" }));
    expect(hasPersistedIdentifiedUser("fixture-key")).toBe(true);

    window.localStorage.clear();
    document.cookie = `ph_fixture-key_posthog=${encodeURIComponent(JSON.stringify({ $user_state: "identified" }))}; path=/`;
    expect(hasPersistedIdentifiedUser("fixture-key")).toBe(true);
  });
});
