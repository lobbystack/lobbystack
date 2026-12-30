// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { COOKIE_CONSENT_STORAGE_KEY, createCookieConsent } from "@/marketing/lib/cookie-consent"

function makeUuidV7(timestampMs = Date.now()): string {
  const hex = timestampMs.toString(16).padStart(12, "0")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-000000000001`
}

const currentDid = "01a2b359-db48-752b-8d03-9e447edb7cbb"
let currentSid = makeUuidV7()

const posthogMock = {
  init: vi.fn(),
  capture: vi.fn(),
  reset: vi.fn(),
  set_config: vi.fn(),
  startSessionRecording: vi.fn(),
  stopSessionRecording: vi.fn(),
  opt_in_capturing: vi.fn(),
  opt_out_capturing: vi.fn(),
  has_opted_out_capturing: vi.fn(() => false),
  get_distinct_id: vi.fn(() => currentDid),
  get_session_id: vi.fn(() => currentSid),
  get_property: vi.fn(() => "anonymous"),
}

vi.mock("posthog-js", () => ({ default: posthogMock }))
vi.mock("@/marketing/lib/session-recorder", () => ({}))

const registeredListeners: Array<{ type: string; listener: EventListenerOrEventListenerObject }> = []
const realAddEventListener = document.addEventListener.bind(document)

function stubBrowser(storedConsent: string | null, url = "https://lobbystack.com/") {
  window.localStorage.clear()
  window.sessionStorage.clear()
  if (storedConsent) {
    window.localStorage.setItem(COOKIE_CONSENT_STORAGE_KEY, storedConsent)
  }

  const parsed = new URL(url)
  window.history.replaceState(null, "", `${parsed.pathname}${parsed.search}${parsed.hash}`)
}

const loadModule = async () => {
  vi.resetModules()
  return import("@/marketing/lib/posthog")
}

beforeEach(() => {
  currentSid = makeUuidV7()
  vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "phc_test_key")
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.lobbystack.com")
  vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
    registeredListeners.push({ type, listener })
    return realAddEventListener(type, listener, options)
  })
  Object.values(posthogMock).forEach((fn) => {
    if (typeof fn === "function" && "mockClear" in fn) fn.mockClear()
  })
  posthogMock.get_distinct_id.mockReturnValue(currentDid)
  posthogMock.get_session_id.mockReturnValue(currentSid)
  posthogMock.get_property.mockReturnValue("anonymous")
})

afterEach(() => {
  for (const { type, listener } of registeredListeners) {
    document.removeEventListener(type, listener)
  }
  registeredListeners.length = 0
  document.body.innerHTML = ""
  window.localStorage.clear()
  window.sessionStorage.clear()
  window.history.replaceState(null, "", "/")
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe("consent state", () => {
  it("treats an unanswered banner as undecided", async () => {
    stubBrowser(null)
    const { readConsentState } = await loadModule()
    expect(readConsentState()).toBe("undecided")
  })

  it.each([
    [true, "granted"],
    [false, "declined"],
  ])("maps analytics=%s to %s", async (analytics, expected) => {
    stubBrowser(JSON.stringify(createCookieConsent(analytics)))
    const { readConsentState } = await loadModule()
    expect(readConsentState()).toBe(expected)
  })
})

describe("startup mode", () => {
  it("counts an undecided visitor without touching their device", async () => {
    stubBrowser(null)
    await loadModule()

    expect(posthogMock.init).toHaveBeenCalledTimes(1)
    const config = posthogMock.init.mock.calls[0]![1]
    expect(config).toMatchObject({
      persistence: "memory",
      autocapture: false,
      capture_dead_clicks: false,
      capture_exceptions: false,
      capture_heatmaps: false,
      capture_pageview: true,
      capture_performance: false,
      disable_session_recording: true,
      disable_surveys: true,
      person_profiles: "identified_only",
    })
  })

  it("uses full tracking once consent is stored", async () => {
    stubBrowser(JSON.stringify(createCookieConsent(true)))
    await loadModule()

    expect(posthogMock.init).toHaveBeenCalledTimes(1)
    expect(posthogMock.init.mock.calls[0]![1]).toMatchObject({
      persistence: "localStorage+cookie",
      cross_subdomain_cookie: true,
      cookieWinsOnConflict: true,
      autocapture: true,
    })
    await vi.waitFor(() =>
      expect(posthogMock.startSessionRecording).toHaveBeenCalledTimes(1)
    )
    expect(posthogMock.set_config).toHaveBeenCalledWith({
      capture_dead_clicks: true,
    })
  })

  it("keeps dead clicks off for a visitor who hasn't answered", async () => {
    stubBrowser(null)
    await loadModule()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(posthogMock.init.mock.calls[0]![1]).toMatchObject({
      capture_dead_clicks: false,
    })
    expect(posthogMock.set_config).not.toHaveBeenCalled()
  })

  it("does not record an undecided visitor", async () => {
    stubBrowser(null)
    await loadModule()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(posthogMock.startSessionRecording).not.toHaveBeenCalled()
  })

  it("collects nothing after an explicit decline", async () => {
    stubBrowser(JSON.stringify(createCookieConsent(false)))
    await loadModule()

    expect(posthogMock.init).not.toHaveBeenCalled()
  })
})

describe("upgrading on accept", () => {
  it("moves an anonymous session onto cookies without reinitializing", async () => {
    stubBrowser(null)
    const { initializePostHog } = await loadModule()

    expect(posthogMock.init).toHaveBeenCalledTimes(1)

    initializePostHog()

    expect(posthogMock.init).toHaveBeenCalledTimes(1)
    expect(posthogMock.set_config).toHaveBeenCalledWith(
      expect.objectContaining({ persistence: "localStorage+cookie" })
    )
    await vi.waitFor(() =>
      expect(posthogMock.startSessionRecording).toHaveBeenCalledTimes(1)
    )
  })

  it("does not start recording after a decline that follows an accept", async () => {
    stubBrowser(null)
    const { disablePostHog, initializePostHog } = await loadModule()

    initializePostHog()
    disablePostHog()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(posthogMock.startSessionRecording).not.toHaveBeenCalled()
  })
})

describe("cross-page and cross-subdomain handoff", () => {
  it("bootstraps an undecided visitor from an incoming handoff hash and cleans the URL", async () => {
    const incomingDid = "01a2b359-1111-752b-8d03-9e447edb7cbb"
    const incomingSid = makeUuidV7()
    stubBrowser(null, `https://lobbystack.com/pricing/#ph_did=${incomingDid}&ph_sid=${incomingSid}`)
    await loadModule()

    expect(window.location.hash).toBe("")
    expect(posthogMock.init.mock.calls[0]![1]).toMatchObject({
      persistence: "memory",
      bootstrap: { distinctID: incomingDid, sessionID: incomingSid },
    })
    expect(window.localStorage.length).toBe(0)
    expect(window.sessionStorage.length).toBe(0)
  })

  it("decorates same-origin and app links on click for undecided visitors, and skips external or hash links", async () => {
    stubBrowser(null)
    await loadModule()

    const pricingLink = document.createElement("a")
    pricingLink.setAttribute("href", "/pricing/")
    const signupLink = document.createElement("a")
    signupLink.setAttribute("href", "https://app.lobbystack.com/en/signup?plan=pro")
    signupLink.setAttribute("data-ph-signup-cta", "")
    const externalLink = document.createElement("a")
    externalLink.setAttribute("href", "https://github.com/lobbystack")
    const anchorLink = document.createElement("a")
    anchorLink.setAttribute("href", "/pricing/#faq")
    document.body.append(pricingLink, signupLink, externalLink, anchorLink)

    for (const link of [pricingLink, signupLink, externalLink, anchorLink]) {
      link.addEventListener("click", (e) => e.preventDefault())
    }

    pricingLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(pricingLink.getAttribute("href")).toBe(
      `${window.location.origin}/pricing/#ph_did=${currentDid}&ph_sid=${currentSid}`,
    )

    signupLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(signupLink.getAttribute("href")).toBe(
      `https://app.lobbystack.com/en/signup?plan=pro#ph_did=${currentDid}&ph_sid=${currentSid}`,
    )

    externalLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(externalLink.getAttribute("href")).toBe("https://github.com/lobbystack")

    anchorLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(anchorLink.getAttribute("href")).toBe("/pricing/#faq")

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(pricingLink.getAttribute("href")).toBe("/pricing/")
    expect(signupLink.getAttribute("href")).toBe("https://app.lobbystack.com/en/signup?plan=pro")
  })

  it("skips same-origin hash decoration once cookies are consented, and skips app handoff when already identified", async () => {
    stubBrowser(JSON.stringify(createCookieConsent(true)))
    await loadModule()

    const pricingLink = document.createElement("a")
    pricingLink.setAttribute("href", "/pricing/")
    const signupLink = document.createElement("a")
    signupLink.setAttribute("href", "https://app.lobbystack.com/en/signup")
    document.body.append(pricingLink, signupLink)
    pricingLink.addEventListener("click", (e) => e.preventDefault())
    signupLink.addEventListener("click", (e) => e.preventDefault())

    pricingLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(pricingLink.getAttribute("href")).toBe("/pricing/")

    // Still hands off to app while anonymous as a resilient fallback.
    signupLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(signupLink.getAttribute("href")).toBe(
      `https://app.lobbystack.com/en/signup#ph_did=${currentDid}&ph_sid=${currentSid}`,
    )
    await new Promise((resolve) => setTimeout(resolve, 10))

    // Once identified, cross-subdomain cookie already owns the session.
    posthogMock.get_property.mockReturnValue("identified")
    signupLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(signupLink.getAttribute("href")).toBe("https://app.lobbystack.com/en/signup")
  })
})
