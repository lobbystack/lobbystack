import posthog from "posthog-js"

import {
  appendAnalyticsHandoffHash,
  consumeAnalyticsHandoffFromLocation,
} from "@/lib/analytics-handoff"
import {
  clearPostHogClientStorage,
  readCookieConsent,
} from "@/marketing/lib/cookie-consent"

const DEFAULT_POSTHOG_HOST = "https://ts.lobbystack.com"
const DEFAULT_POSTHOG_UI_HOST = "https://us.posthog.com"
const DEFAULT_APP_URL = "https://app.lobbystack.com"
const SIGNUP_CTA_SELECTOR = "[data-ph-signup-cta]"

// The dashboard's project, so an anonymous visitor merges into the user they
// become at signup (see src/lib/client-analytics.ts).
const projectKey = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN
const apiHost = process.env.NEXT_PUBLIC_POSTHOG_HOST || DEFAULT_POSTHOG_HOST
const uiHost = DEFAULT_POSTHOG_UI_HOST
const appOrigin = (() => {
  try {
    return new URL(process.env.NEXT_PUBLIC_APP_URL || DEFAULT_APP_URL).origin
  } catch {
    return DEFAULT_APP_URL
  }
})()
const canCapture = typeof window !== "undefined" && Boolean(projectKey)
let isInitialized = false
let isNavigationListenerAttached = false

export type ConsentState = "granted" | "declined" | "undecided"

/** Nothing stored yet means the visitor has not answered the banner. */
export function readConsentState(): ConsentState {
  const consent = readCookieConsent()

  if (!consent) return "undecided"
  return consent.analytics ? "granted" : "declined"
}

/**
 * Before the visitor answers the banner we keep everything in page memory, so
 * nothing is written to their device and no person profile is created. Counting
 * a visit is the only purpose, so every add-on the project's remote config could
 * switch on (recording, heatmaps, dead clicks, exceptions, web vitals, surveys)
 * is turned off here.
 */
const anonymousConfig = {
  autocapture: false,
  capture_dead_clicks: false,
  capture_exceptions: false,
  capture_heatmaps: false,
  capture_pageview: true,
  capture_pageleave: "if_capture_pageview",
  capture_performance: false,
  disable_session_recording: true,
  disable_surveys: true,
  person_profiles: "identified_only",
  persistence: "memory",
} as const

/**
 * Everything the visitor agreed to once they accept. Recording and dead clicks
 * stay off here, and `startRecording` turns them on once our bundled code has
 * loaded.
 */
const consentedConfig = {
  autocapture: true,
  capture_pageview: true,
  capture_pageleave: "if_capture_pageview",
  cross_subdomain_cookie: true,
  cookieWinsOnConflict: true,
  disable_session_recording: true,
  persistence: "localStorage+cookie",
  session_recording: {
    // Inputs and passwords are masked by the SDK defaults. Text is not, so mask
    // the values rendered back from them, such as the calculator results.
    maskTextSelector: ".ph-mask",
  },
} as const

let isRecordingWanted = false

/**
 * The SDK otherwise fetches the recorder as a separate script from the
 * PostHog host, and Safari 27 and some Firefox setups never run it, so those
 * visitors were never recorded. Serving it from our own bundle avoids that.
 * It is only loaded for visitors who accepted, since nobody else is recorded.
 */
const startRecording = () => {
  isRecordingWanted = true

  import("@/marketing/lib/session-recorder")
    .then(() => {
      if (!isRecordingWanted) return
      posthog.set_config({ capture_dead_clicks: true })
      posthog.startSessionRecording()
    })
    .catch(() => {})
}

const attachLinkHandoff = (anchor: HTMLAnchorElement) => {
  if (!isInitialized || anchor.hasAttribute("download")) return
  const consent = readConsentState()
  if (consent === "declined") return

  const originalHref = anchor.getAttribute("href")
  if (!originalHref) return

  let currentUrl: URL
  let targetUrl: URL
  try {
    currentUrl = new URL(window.location.href)
    targetUrl = new URL(originalHref, currentUrl.href)
  } catch {
    return
  }

  const isSameOrigin = targetUrl.origin === currentUrl.origin
  const isAppOrigin = targetUrl.origin === appOrigin
  if (!isSameOrigin && !isAppOrigin) return
  if (isSameOrigin && targetUrl.pathname === currentUrl.pathname && targetUrl.search === currentUrl.search) {
    return
  }

  // Same-origin links only need hash handoff while consent is undecided
  // (memory persistence), so multi-page marketing visits stay in one session
  // without self-referrals or browser storage. Cross-subdomain links to the
  // app carry the anonymous identity/session whenever the visitor is not yet
  // identified, so signups attribute back to the landing entry source.
  if (isSameOrigin && consent !== "undecided") return
  const client = posthog as typeof posthog & {
    get_distinct_id?: () => string
    get_session_id?: () => string
    get_property?: (key: string) => unknown
  }
  if (isAppOrigin && client.get_property?.("$user_state") === "identified") return

  const distinctID = client.get_distinct_id?.()
  const sessionID = client.get_session_id?.()
  if (!distinctID || !sessionID) return

  const decoratedHref = appendAnalyticsHandoffHash(
    originalHref,
    { distinctID, sessionID },
    currentUrl.href,
  )
  if (!decoratedHref) return

  anchor.setAttribute("href", decoratedHref)
  window.setTimeout(() => {
    if (anchor.getAttribute("href") === decoratedHref) {
      anchor.setAttribute("href", originalHref)
    }
  }, 0)
}

const attachNavigationListeners = () => {
  if (isNavigationListenerAttached) return
  isNavigationListenerAttached = true

  window.document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return

    const signupCta = event.target.closest(SIGNUP_CTA_SELECTOR)
    if (signupCta instanceof HTMLElement) {
      captureLandingSignupCtaClick(getSignupCtaProperties(signupCta))
    }

    const anchor = event.target.closest("a[href]")
    if (anchor instanceof HTMLAnchorElement) {
      attachLinkHandoff(anchor)
    }
  })

  window.document.addEventListener("auxclick", (event) => {
    if (event.button !== 1 || !(event.target instanceof Element)) return
    const anchor = event.target.closest("a[href]")
    if (anchor instanceof HTMLAnchorElement) {
      attachLinkHandoff(anchor)
    }
  })
}

const start = (consented: boolean) => {
  if (isInitialized) return

  const handoff = consumeAnalyticsHandoffFromLocation()

  posthog.init(projectKey!, {
    api_host: apiHost,
    ui_host: uiHost,
    defaults: "2026-05-30",
    ...(consented ? consentedConfig : anonymousConfig),
    ...(!consented && handoff
      ? { bootstrap: { distinctID: handoff.distinctID, sessionID: handoff.sessionID } }
      : {}),
  })

  isInitialized = true
  attachNavigationListeners()
  if (consented) startRecording()
}

type LandingSignupCtaClickProperties = {
  action?: string | undefined
  destination?: string | undefined
  label?: string | undefined
  plan?: string | undefined
  section: string
}

const getSignupCtaProperties = (
  element: HTMLElement
): LandingSignupCtaClickProperties => ({
  action: element.dataset.phCaptureAttributeAction,
  destination:
    element.dataset.phCaptureAttributeDestination ||
    element.getAttribute("href") ||
    "signup",
  label: element.dataset.phCaptureAttributeLabel || element.textContent?.trim(),
  plan: element.dataset.phCaptureAttributePlan,
  section: element.dataset.phCaptureAttributeSection || "unknown",
})

/** Called when the visitor accepts. Upgrades an anonymous session in place. */
export function initializePostHog() {
  if (!canCapture || !projectKey) return false

  if (!isInitialized) {
    start(true)
    return true
  }

  const client = posthog as typeof posthog & {
    has_opted_out_capturing?: () => boolean
    opt_in_capturing?: (options?: { captureEventName?: false }) => void
  }

  if (client.has_opted_out_capturing?.()) {
    client.opt_in_capturing?.({ captureEventName: false })
  }

  // Documented path for moving off memory persistence without reinitializing.
  // Autocapture only binds at init, and set_config cannot unset the add-ons
  // the anonymous config turned off, so those start on the next page load.
  posthog.set_config({ ...consentedConfig })
  startRecording()

  return true
}

/** Called when the visitor declines. An explicit no stops collection entirely. */
export function disablePostHog() {
  isRecordingWanted = false

  if (canCapture && isInitialized) {
    const client = posthog as typeof posthog & {
      opt_out_capturing?: () => void
      stopSessionRecording?: () => void
    }

    client.stopSessionRecording?.()
    posthog.reset()
    client.opt_out_capturing?.()
  }

  clearPostHogClientStorage()
}

if (canCapture) {
  const consent = readConsentState()

  if (consent !== "declined") {
    start(consent === "granted")
  }
}

export function captureLandingSignupCtaClick({
  action = "try_for_free",
  destination = "signup",
  label = "Try for free",
  plan,
  section,
}: LandingSignupCtaClickProperties) {
  if (!canCapture || !isInitialized) return

  posthog.capture("landing.signup_cta_clicked", {
    action,
    destination,
    label,
    plan,
    section,
  })
}

export { posthog }
