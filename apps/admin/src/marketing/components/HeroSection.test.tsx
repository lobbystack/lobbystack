import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"

import { HeroSection } from "@/marketing/components/HeroSection"
import { SUPPORTED_LOCALES } from "@/marketing/i18n/config"

// Chrome skips a transparent element when it picks the largest paint, so a
// heading that fades in leaves the navbar logo, an image that loads late on
// a phone, as the page's largest paint.
it.each(SUPPORTED_LOCALES)("paints the hero heading at once in %s, while the lines under it still fade in", (locale) => {
  const html = renderToStaticMarkup(<HeroSection locale={locale} />)
  const heading = /<h1 class="([^"]*)"/.exec(html)?.[1] ?? ""
  expect(heading.split(/\s+/)).toContain("display-heading")
  expect(heading).not.toMatch(/animate-|opacity-0/)
  expect(html).toMatch(/<p class="animate-fade-up /)
})
