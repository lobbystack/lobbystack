import type { ScreenshotSource } from "@/marketing/components/system/AppFrame"
import type { Locale } from "@/marketing/i18n"

// Product screenshots in public/screenshots, at their pixel sizes.

/**
 * A direct business's dashboard home, Northside Plumbing, in the page's
 * language. The homepage loads it eagerly right under the hero, so phones get
 * a smaller copy instead of the full shot.
 */
export function dashboardShot(locale: Locale): ScreenshotSource {
  const base = locale === "en" ? "/screenshots/dashboard-window" : `/screenshots/dashboard-window-${locale}`
  return {
    src: `${base}.webp`,
    width: 2880,
    height: 1760,
    srcSet: [800, 1200, 1600].map((width) => `${base}-${width}.webp ${width}w`).concat(`${base}.webp 2880w`).join(", "),
    sizes: "(min-width: 72rem) 68rem, calc(100vw - 3rem)",
  }
}

/** The dashboard pages shown on feature pages: Summit Heating & Cooling's Inbox, Analytics and Knowledge. */
export type FeatureShotName = "inbox" | "analytics" | "knowledge"

export function featureShot(name: FeatureShotName, locale: Locale): ScreenshotSource {
  return {
    src: locale === "en" ? `/screenshots/feature-${name}.webp` : `/screenshots/feature-${name}-${locale}.webp`,
    width: 2880,
    height: 1760,
  }
}
