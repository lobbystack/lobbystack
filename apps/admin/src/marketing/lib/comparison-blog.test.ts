import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import sharp from "sharp"
import { describe, expect, it } from "vitest"
import { SUPPORTED_LOCALES, translatedBasePaths, type Locale } from "@/marketing/i18n"
import { MARKETING_REDIRECTS } from "@/marketing/response-headers"

const competitorSlugs = [
  "upfirst-alternative",
  "my-ai-front-desk-alternative",
  "smith-ai-alternative",
  "goodcall-alternative",
  "rosie-ai-alternative",
  "zoom-ai-receptionist-alternative",
  "dialzara-alternative",
  "ringcentral-ai-receptionist-alternative",
  "nextiva-xbert-alternative",
  "quo-sona-alternative",
  "cloudtalk-ai-receptionist-alternative",
  "moneypenny-ai-receptionist-alternative",
  "elevenlabs-reception-alternative",
  "ruby-receptionists-alternative",
  "vapi-alternative",
  "gohighlevel-ai-receptionist-alternative",
] as const

const comparisonSlugs = [
  ...competitorSlugs,
  "ai-receptionist-vs-virtual-receptionist",
  "ai-receptionist-vs-voicemail",
  "ai-receptionist-savings",
  "how-much-does-an-answering-service-cost",
  "best-answering-service-for-small-business",
  "best-hvac-answering-services",
  "automated-answering-service",
  "what-is-a-phone-answering-service",
  "free-ai-receptionist",
  "best-plumbing-answering-services",
  "best-property-management-answering-services",
  "best-answering-services-for-contractors",
  "law-firm-answering-service",
  "outsourced-phone-answering-france",
  "ai-phone-system-small-business",
  "white-label-ai-voice-agent-platforms",
  "phone-answering-service-quebec",
  "virtual-secretary-quebec",
  "dental-answering-service",
  "bilingual-answering-service",
  "n8n-ai-receptionist",
  "real-estate-answering-service",
  "funeral-home-answering-service",
] as const

const rootPath = (path: string) =>
  fileURLToPath(new URL(`../../../${path}`, import.meta.url))

const frontmatterValue = (source: string, key: string) =>
  source.match(new RegExp(`^${key}:\\s*"([^"]+)"`, "m"))?.[1]

const postPath = (slug: string, locale: Locale) =>
  rootPath(`content/blog/${locale === "en" ? "" : `${locale}/`}${slug}.md`)

const translatedLocales = SUPPORTED_LOCALES.filter((locale) => locale !== "en")

const sourceFiles = (directory: string): string[] =>
  readdirSync(directory).flatMap((entry) => {
    const path = `${directory}/${entry}`
    if (statSync(path).isDirectory()) return sourceFiles(path)
    if (entry.endsWith(".test.ts") || entry.endsWith(".test.tsx")) return []
    return /\.(js|ts|tsx|md)$/.test(entry) ? [path] : []
  })

describe("competitor comparison blog collection", () => {
  it("keeps a complete post in every language with matching slugs", () => {
    for (const slug of comparisonSlugs) {
      for (const locale of SUPPORTED_LOCALES) {
        const path = postPath(slug, locale)
        expect(existsSync(path), `missing ${locale} post ${slug}`).toBe(true)

        const source = readFileSync(path, "utf8")
        expect(frontmatterValue(source, "canonicalSlug")).toBe(slug)
        expect(frontmatterValue(source, "locale")).toBe(locale)
      }
    }
  })

  it("enforces search metadata and fresh-content fields", () => {
    for (const slug of comparisonSlugs) {
      for (const locale of SUPPORTED_LOCALES) {
        const source = readFileSync(postPath(slug, locale), "utf8")
        const title = frontmatterValue(source, "title")
        const seoTitle = frontmatterValue(source, "seoTitle")
        const description = frontmatterValue(source, "description")
        const updatedDate = source.match(/^updatedDate:\s*(.+)$/m)?.[1]

        expect(title?.length, `${locale} ${slug} title`).toBeLessThanOrEqual(60)
        expect(
          seoTitle?.length,
          `${locale} ${slug} seoTitle`
        ).toBeLessThanOrEqual(60)
        expect(
          description?.length,
          `${locale} ${slug} description minimum`
        ).toBeGreaterThanOrEqual(140)
        expect(
          description?.length,
          `${locale} ${slug} description maximum`
        ).toBeLessThanOrEqual(170)
        expect(
          Number.isNaN(Date.parse(updatedDate ?? "")),
          `${locale} ${slug} updatedDate`
        ).toBe(false)
      }
    }
  })

  it("keeps prose free of the main stop-slop markers", () => {
    const bannedPhrases = [
      "Here's the thing",
      "The uncomfortable truth",
      "Let that sink in",
      "In today's fast-paced",
      "At the end of the day",
    ]

    for (const slug of comparisonSlugs) {
      for (const locale of SUPPORTED_LOCALES) {
        const source = readFileSync(postPath(slug, locale), "utf8")
        expect(source, `${locale} ${slug} em dash`).not.toContain("—")
        for (const phrase of bannedPhrases) {
          expect(source, `${locale} ${slug}: ${phrase}`).not.toContain(phrase)
        }
      }
    }
  })

  it("keeps LobbyStack's core offer visible in every competitor post", () => {
    for (const slug of competitorSlugs) {
      const english = readFileSync(postPath(slug, "en"), "utf8")
      const french = readFileSync(postPath(slug, "fr"), "utf8")

      expect(english, slug).toContain("15 browser test minutes")
      expect(english, slug).not.toContain("30 voice minutes")
      expect(english, slug).not.toContain("phone number free for 14 days")
      expect(english, slug).not.toMatch(/\ball features\b/)
      expect(english, slug).toContain("## Choose LobbyStack")
      expect(english, slug).toContain("## Verdict")
      expect(english, slug).not.toMatch(
        /LobbyStack includes fewer|comparison is close|Rosie wins/
      )

      expect(french, slug).toMatch(/15 minutes d['’]essai dans le navigateur/)
      expect(french, slug).not.toContain("30 minutes vocales")
      expect(french, slug).not.toContain("numéro de téléphone gratuit pendant 14 jours")
      expect(french, slug).toContain("## Choisissez LobbyStack")
      expect(french, slug).toContain("## Verdict")
      expect(french, slug).not.toMatch(
        /LobbyStack inclut moins|comparaison est serrée|Rosie gagne/
      )

      const spanish = readFileSync(postPath(slug, "es"), "utf8")
      expect(spanish, slug).toContain("15 minutos de prueba en el navegador")
      expect(spanish, slug).not.toContain("30 minutos de voz")
      expect(spanish, slug).not.toContain("número de teléfono gratis durante 14 días")
      expect(spanish, slug).toContain("## Elija LobbyStack")
      expect(spanish, slug).toContain("## Veredicto")

      const serbian = readFileSync(postPath(slug, "sr"), "utf8")
      expect(serbian, slug).toContain("15 minuta probnih poziva u pregledaču")
      expect(serbian, slug).not.toContain("30 minuta razgovora")
      expect(serbian, slug).not.toContain("broj telefona besplatno 14 dana")
      expect(serbian, slug).toContain("## Izaberite LobbyStack")
      expect(serbian, slug).toContain("## Zaključak")
      expect(serbian, slug).not.toMatch(/[\u0400-\u04FF]/)
    }
  })

  it("registers reciprocal localized routes", () => {
    for (const slug of comparisonSlugs) {
      expect(translatedBasePaths).toContain(`/blog/${slug}/`)
    }
  })

  it("ships one correctly sized shared cover for each article pair", async () => {
    for (const slug of comparisonSlugs) {
      const expectedCover = `/illustrations/${slug}-hero.webp`
      const english = readFileSync(postPath(slug, "en"), "utf8")
      const french = readFileSync(postPath(slug, "fr"), "utf8")
      const englishAlt = frontmatterValue(english, "coverImageAlt")
      const frenchAlt = frontmatterValue(french, "coverImageAlt")
      const imagePath = rootPath(`public${expectedCover}`)

      expect(frontmatterValue(english, "coverImage")).toBe(expectedCover)
      expect(frontmatterValue(french, "coverImage")).toBe(expectedCover)
      for (const locale of translatedLocales) {
        const source = readFileSync(postPath(slug, locale), "utf8")
        expect(frontmatterValue(source, "coverImage"), `${locale} ${slug}`).toBe(
          expectedCover
        )
        expect(
          frontmatterValue(source, "coverImageAlt")?.length,
          `${locale} ${slug} cover alt`
        ).toBeGreaterThanOrEqual(20)
      }
      expect(
        englishAlt?.length,
        `${slug} English cover alt`
      ).toBeGreaterThanOrEqual(20)
      expect(
        frenchAlt?.length,
        `${slug} French cover alt`
      ).toBeGreaterThanOrEqual(20)
      expect(existsSync(imagePath), `missing cover ${expectedCover}`).toBe(true)

      if (existsSync(imagePath)) {
        const metadata = await sharp(imagePath).metadata()
        expect(metadata.format, expectedCover).toBe("webp")
        expect(metadata.width, expectedCover).toBe(1672)
        expect(metadata.height, expectedCover).toBe(941)
      }
    }
  })
})

describe("comparison route migration", () => {
  it("redirects every retired route to a blog destination", () => {
    expect(MARKETING_REDIRECTS["/comparison/"]).toBe("/blog/")
    expect(MARKETING_REDIRECTS["/fr/comparison/"]).toBe("/fr/blog/")
    expect(MARKETING_REDIRECTS["/compare/ai-receptionist-vs-virtual-receptionist/"]).toBe(
      "/blog/ai-receptionist-vs-virtual-receptionist/"
    )
    expect(MARKETING_REDIRECTS["/compare/ai-receptionist-vs-voicemail/"]).toBe(
      "/blog/ai-receptionist-vs-voicemail/"
    )
  })

  it("does not leave retired comparison links in live source", () => {
    // response-headers.ts lists the retired routes on purpose.
    const files = [...sourceFiles(rootPath("src/marketing")), ...sourceFiles(rootPath("content"))]
    for (const path of files.filter((file) => !file.endsWith("/response-headers.ts"))) {
      const source = readFileSync(path, "utf8")
      expect(source, path).not.toMatch(/\/comparison\/|\/compare\//)
    }
  })
})
