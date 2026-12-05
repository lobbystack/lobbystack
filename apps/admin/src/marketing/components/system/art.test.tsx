// @vitest-environment jsdom
import { intlLocale, partnerTierCatalog, partnerTierSlugs } from "@lobbystack/shared"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { Scene, TileFieldArt } from "@/marketing/components/system/art"
import { SUPPORTED_LOCALES, type Locale } from "@/marketing/i18n"
import { wholeUsd } from "@/marketing/lib/money"
import { getWhiteLabelCopy } from "@/marketing/lib/white-label-copy"
import { HomePage } from "@/marketing/pages/HomePage"
import { WhiteLabelPage } from "@/marketing/pages/WhiteLabelPage"

/** Illustrations carry this class; Firecrawl drops it under `onlyMainContent`, as the website import reads pages. */
const decoration = ".fc-decoration"

const parse = (html: string) => new DOMParser().parseFromString(html, "text/html")

/** The page's text as a reader that drops `.fc-decoration` elements gets it. */
const readerText = (page: Document) => {
  page.querySelectorAll(decoration).forEach((element) => element.remove())
  return page.body.textContent ?? ""
}

/** The made-up package prices the white-label art draws, as WhiteLabelArt formats them. */
const drawnMoney = (locale: Locale, amount: number) =>
  new Intl.NumberFormat(intlLocale(locale), {
    style: "currency",
    currency: locale === "en" ? "USD" : "EUR",
    maximumFractionDigits: 0,
  }).format(amount)

describe("illustrations", () => {
  it("mark their outermost element as decoration for screen readers, Firecrawl and search snippets", () => {
    for (const html of [
      renderToStaticMarkup(
        <Scene width={100} height={100}>
          <span>Example</span>
        </Scene>
      ),
      renderToStaticMarkup(<TileFieldArt />),
    ]) {
      const root = parse(html).body.firstElementChild
      expect(root?.matches(decoration)).toBe(true)
      expect(root?.getAttribute("aria-hidden")).toBe("true")
      expect(root?.hasAttribute("data-nosnippet")).toBe(true)
    }
  })

  it.each(SUPPORTED_LOCALES)("leave the white-label art's example prices out of the page text in %s", (locale) => {
    const page = parse(renderToStaticMarkup(<WhiteLabelPage locale={locale} />))
    const art = getWhiteLabelCopy(locale).earnArt
    const setupFee = `${art.oneTime}${art.setupFee}${drawnMoney(locale, 199)}`
    const packages = `${art.essentials}${drawnMoney(locale, 149)}${art.perMonth}`
    const drawn = [...page.querySelectorAll(decoration)].map((element) => element.textContent ?? "").join("\n")
    expect(drawn).toContain(setupFee)
    expect(drawn).toContain(packages)

    const text = readerText(page)
    expect(text).not.toContain(setupFee)
    expect(text).not.toContain(packages)
    for (const slug of partnerTierSlugs) {
      const tier = partnerTierCatalog[slug]
      expect(text).toContain(wholeUsd(locale, tier.monthlyChargeCents))
      expect(text).toContain(wholeUsd(locale, tier.annualEffectiveMonthlyChargeCents ?? tier.monthlyChargeCents))
    }
  })

  it("leave the home page's scenes out of the page text and keep its headings", () => {
    const page = parse(renderToStaticMarkup(<HomePage locale="en" />))
    // Tiles are the kit's cards, so each one belongs to a picture.
    const tiles = [...page.querySelectorAll(".rounded-\\[1\\.25rem\\].border")]
    expect(tiles.length).toBeGreaterThan(0)
    for (const tile of tiles) expect(tile.closest(decoration)).not.toBeNull()
    const headings = [...page.querySelectorAll("h1, h2")].map((heading) => heading.textContent ?? "")
    const text = readerText(page)
    for (const heading of headings) expect(text).toContain(heading)
  })
})
