// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  posthog: {
    __loaded: false,
    init: vi.fn(),
    has_opted_out_capturing: vi.fn(() => true),
    opt_out_capturing: vi.fn(),
    captureException: vi.fn(),
  },
}));
vi.mock("posthog-js", () => ({ default: mocks.posthog }));

/** Starts analytics the way the dashboard does, with the environment as stubbed. */
async function start() {
  const { initializeClientAnalytics } = await import("./client-analytics");
  initializeClientAnalytics();
}

function initConfig() {
  return mocks.posthog.init.mock.calls[0]![1] as {
    before_send: (event: { properties: Record<string, unknown> } | null) => { properties: Record<string, unknown> } | null;
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.resetModules();
  mocks.posthog.__loaded = false;
  mocks.posthog.has_opted_out_capturing.mockReturnValue(true);
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.cookie = "ph_fixture-key_posthog=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  window.history.replaceState(null, "", "/");
});

describe("client analytics initialization", () => {
  it("initializes once with the documented Next.js configuration", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture-key");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_HOST", "https://ts.lobbystack.com");
    await start();
    expect(mocks.posthog.init).toHaveBeenCalledTimes(1);
    const [token, config] = mocks.posthog.init.mock.calls[0]!;
    expect(token).toBe("fixture-key");
    expect(config).toMatchObject({
      api_host: "https://ts.lobbystack.com",
      ui_host: "https://us.posthog.com",
      defaults: "2026-05-30",
      autocapture: false,
      capture_dead_clicks: false,
      mask_all_text: true,
      mask_all_element_attributes: true,
      capture_exceptions: false,
      capture_pageview: "history_change",
      capture_pageleave: "if_capture_pageview",
      persistence: "localStorage+cookie",
      cross_subdomain_cookie: true,
      cookieWinsOnConflict: true,
      opt_out_capturing_by_default: true,
      save_campaign_params: true,
      save_referrer: true,
      session_recording: { maskTextSelector: ".ph-mask" },
    });
  });

  it("sends to the first-party proxy when no host is configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture-key");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_HOST", "");
    await start();
    expect(mocks.posthog.init.mock.calls[0]![1]).toMatchObject({ api_host: "https://ts.lobbystack.com" });
  });

  // PostHog keeps an opt-in in localStorage and starts opted in from it, so a
  // page whose business or partner has telemetry off, such as the partner
  // console after a business that has it on, would capture its page view.
  it("withdraws an opt-in an earlier page stored, before PostHog captures this page", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture-key");
    mocks.posthog.has_opted_out_capturing.mockReturnValue(false);
    await start();
    expect(mocks.posthog.opt_out_capturing).toHaveBeenCalledTimes(1);
    expect(mocks.posthog.init.mock.invocationCallOrder[0]).toBeLessThan(mocks.posthog.opt_out_capturing.mock.invocationCallOrder[0]!);
  });

  it("leaves PostHog as it is when it starts opted out", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture-key");
    await start();
    expect(mocks.posthog.opt_out_capturing).not.toHaveBeenCalled();
  });

  it("doesn't initialize again once PostHog is loaded", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture-key");
    mocks.posthog.__loaded = true;
    await start();
    expect(mocks.posthog.init).not.toHaveBeenCalled();
  });

  it("does not initialize without a token", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_HOST", "");
    await start();
    expect(mocks.posthog.init).not.toHaveBeenCalled();
  });

  it("sends browser errors to PostHog once it has started", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture-key");
    const { captureBrowserError } = await import("./browser-error-reporting");
    mocks.posthog.__loaded = true;
    mocks.posthog.has_opted_out_capturing.mockReturnValue(false);

    captureBrowserError(new Error("before"));
    expect(mocks.posthog.captureException).not.toHaveBeenCalled();

    await start();
    captureBrowserError(new Error("after"));
    expect(mocks.posthog.captureException).toHaveBeenCalledWith(expect.objectContaining({ message: "after" }), expect.anything());
  });

  it("drops events while opted out and sanitizes URLs when capturing", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture-key");
    await start();
    const { before_send } = initConfig();
    const event = { properties: { $current_url: "https://example.invalid/demo/private-token?token=secret#secret", $referrer: "https://example.invalid/login?email=private@example.invalid" } };

    expect(before_send(event)).toBeNull();

    mocks.posthog.has_opted_out_capturing.mockReturnValue(false);
    expect(before_send(event)?.properties).toEqual({ $current_url: "https://example.invalid/demo/[token]", $referrer: "https://example.invalid/login" });
  });

  it("strips token and query data from initial person properties", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture-key");
    mocks.posthog.has_opted_out_capturing.mockReturnValue(false);
    await start();
    const { before_send } = initConfig();
    const event = { properties: {
      $set: { $current_url: "https://example.invalid/reset-password/private?code=secret", plan: "free_cloud" },
      $set_once: { $initial_current_url: "https://example.invalid/demo/private?email=user@example.invalid", $initial_referrer: "https://example.invalid/login?token=secret#secret" },
    } };
    expect(before_send(event)?.properties).toEqual({
      $set: { $current_url: "https://example.invalid/reset-password/[token]", plan: "free_cloud" },
      $set_once: { $initial_current_url: "https://example.invalid/demo/[token]", $initial_referrer: "https://example.invalid/login" },
    });
  });

  it("removes nested web-vitals URLs and DOM attribution", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture-key");
    mocks.posthog.has_opted_out_capturing.mockReturnValue(false);
    await start();
    const { before_send } = initConfig();
    const event = { properties: { $web_vitals_LCP_event: { name: "LCP", value: 123, $current_url: "https://example.invalid/private?token=secret", entries: [{ url: "private" }], attribution: { element: "private" } } } };
    expect(before_send(event)?.properties.$web_vitals_LCP_event).toEqual({ name: "LCP", value: 123 });
  });

  it("consumes a marketing handoff hash, persists it across auth redirects, and bootstraps PostHog", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture-key");
    const nowHex = Date.now().toString(16).padStart(12, "0");
    const sid = `${nowHex.slice(0, 8)}-${nowHex.slice(8, 12)}-7000-8000-000000000001`;
    const did = "01a2b359-db48-752b-8d03-9e447edb7cbb";
    window.history.replaceState(null, "", `/en/signup?plan=pro#ph_did=${did}&ph_sid=${sid}`);

    await start();

    expect(window.location.hash).toBe("");
    expect(window.location.search).toBe("?plan=pro");
    expect(mocks.posthog.init.mock.calls[0]![1]).toMatchObject({
      bootstrap: { distinctID: did, sessionID: sid },
    });

    // Simulate a full-page reload onto onboarding after signup/OAuth.
    mocks.posthog.init.mockClear();
    mocks.posthog.__loaded = false;
    window.history.replaceState(null, "", "/onboarding/website");
    await start();

    expect(mocks.posthog.init.mock.calls[0]![1]).toMatchObject({
      bootstrap: { distinctID: did, sessionID: sid },
    });
  });

  it("never overwrites an already-identified operator with an anonymous handoff on dashboard routes", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture-key");
    window.localStorage.setItem("ph_fixture-key_posthog", JSON.stringify({ $user_state: "identified" }));
    const nowHex = Date.now().toString(16).padStart(12, "0");
    const sid = `${nowHex.slice(0, 8)}-${nowHex.slice(8, 12)}-7000-8000-000000000002`;
    const did = "01a2b359-db48-752b-8d03-9e447edb7cbb";
    window.history.replaceState(null, "", `/?lng=en#ph_did=${did}&ph_sid=${sid}`);

    await start();

    expect(window.location.hash).toBe("");
    expect(mocks.posthog.init.mock.calls[0]![1]).not.toHaveProperty("bootstrap");
    expect(window.sessionStorage.getItem("lobbystack.posthog-handoff")).toBeNull();
  });

  it("queues an incoming handoff on sensitive auth routes even if stale identified state exists", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "fixture-key");
    window.localStorage.setItem("ph_fixture-key_posthog", JSON.stringify({ $user_state: "identified" }));
    const nowHex = Date.now().toString(16).padStart(12, "0");
    const sid = `${nowHex.slice(0, 8)}-${nowHex.slice(8, 12)}-7000-8000-000000000003`;
    const did = "01a2b359-db48-752b-8d03-9e447edb7cbb";
    window.history.replaceState(null, "", `/en/signup#ph_did=${did}&ph_sid=${sid}`);

    await start();

    expect(window.location.hash).toBe("");
    expect(mocks.posthog.init.mock.calls[0]![1]).not.toHaveProperty("bootstrap");
    expect(window.sessionStorage.getItem("lobbystack.posthog-handoff")).toContain(did);
  });
});
