import { setupPrompts } from "@lobbystack/shared"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { handWrittenMcpTools, mcpTools } from "@/lib/mcp/tools"
import { getCopy, getRouteSeo, SUPPORTED_LOCALES, translatedBasePaths, type Locale } from "@/marketing/i18n"
import { markdownAlternatePath } from "@/marketing/lib/agent-discovery"
import { getMcpCopy, mcpAgencyDocsUrl, MCP_SERVER_URL, mcpToolGroups } from "@/marketing/lib/mcp-page-copy"
import { getMcpFaqs } from "@/marketing/lib/mcp-page-faqs"
import { mcpMarkdown } from "@/marketing/lib/mcp-page-markdown"
import { publicPages } from "@/marketing/lib/pages"
import { markdownTwin } from "@/marketing/markdown-twins"
import { McpPage, mcpPageSeo } from "@/marketing/pages/McpPage"

const leafPaths = (value: unknown, prefix = ""): string[] => {
  if (!value || typeof value !== "object") return [prefix]
  if (Array.isArray(value)) return value.flatMap((child, index) => leafPaths(child, `${prefix}[${index}]`))
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key))
}

const render = (locale: Locale) => renderToStaticMarkup(<McpPage locale={locale} />)
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ")

describe("MCP server page", () => {
  // The page shows the hand-written tools. The rest come from the API's operations, and the Help Center lists them all.
  it("lists the MCP server's hand-written tools, each with the scope it needs", () => {
    const onPage = Object.values(mcpToolGroups)
      .flat()
      .map((tool) => `${tool.name} ${tool.scope}`)
      .sort()
    expect(onPage).toEqual(handWrittenMcpTools.map((tool) => `${tool.name} ${tool.scope}`).sort())
    const served = new Set(mcpTools.map((tool) => `${tool.name} ${tool.scope}`))
    for (const tool of onPage) expect(served).toContain(tool)
  })

  it.each(SUPPORTED_LOCALES)("shows every tool name and the server URL in %s", (locale) => {
    const html = render(locale)
    for (const tool of handWrittenMcpTools) expect(html).toContain(tool.name)
    expect(html).toContain(MCP_SERVER_URL)
  })

  it.each(SUPPORTED_LOCALES)("shows the section for agencies in %s, linking to their guide", async (locale) => {
    const copy = getMcpCopy(locale).agencies
    const html = render(locale)
    expect(html).toContain('id="agencies"')
    expect(text(html)).toContain(copy.title)
    expect(html).toContain(`href="${mcpAgencyDocsUrl(locale)}"`)
    const body = await (await markdownTwin(locale, "features/mcp"))?.text()
    expect(body).toContain(copy.title)
    expect(body).toContain(mcpAgencyDocsUrl(locale))
  })

  it.each(SUPPORTED_LOCALES)("offers the setup prompts in %s, with the same English text in the Markdown twin", (locale) => {
    const html = render(locale)
    expect(html.split(`>${getCopy(locale).setupPrompts.copy}</span>`)).toHaveLength(4)
    expect(html).not.toContain(setupPrompts.saas.split("\n")[0])
    for (const id of ["no-code", "saas", "white-label"] as const) expect(mcpMarkdown(locale)).toContain(setupPrompts[id])
  })

  it("puts the main keyword in the English title and the page text", () => {
    const html = render("en")
    const keyword = /AI receptionist MCP server/i
    expect(mcpPageSeo("en").title).toMatch(keyword)
    expect(text(html.match(/<main[^>]*>.*<\/main>/s)?.[0] ?? "")).toMatch(keyword)
  })

  it.each(SUPPORTED_LOCALES)("sends the %s hero and closing sign-ups to that language's dashboard", (locale) => {
    const signup = `https://app.lobbystack.com/${locale}/signup`
    const main = render(locale).match(/<main[^>]*>.*<\/main>/s)?.[0] ?? ""
    const hrefs = [...main.matchAll(/href="([^"]+)"/g)].map(([, href]) => href)
    expect(hrefs.filter((href) => href === signup)).toHaveLength(2)
  })

  it.each(SUPPORTED_LOCALES)("never mentions a limit on simultaneous calls in %s", (locale) => {
    const all = `${render(locale)} ${mcpMarkdown(locale)}`.toLowerCase()
    expect(all).not.toMatch(/simultaneous|concurrent|simultan|istovremen/)
  })

  it.each(SUPPORTED_LOCALES.filter((locale) => locale !== "en"))("translates every line into %s", (locale) => {
    expect(leafPaths(getMcpCopy(locale)).sort()).toEqual(leafPaths(getMcpCopy("en")).sort())
    expect(getMcpFaqs(locale)).toHaveLength(getMcpFaqs("en").length)
    expect(getMcpCopy(locale).hero.intro).not.toBe(getMcpCopy("en").hero.intro)
  })

  it("writes Serbian copy in Latin script only", () => {
    expect(JSON.stringify(getMcpCopy("sr")) + JSON.stringify(getMcpFaqs("sr")) + mcpMarkdown("sr")).not.toMatch(/[Ѐ-ӿ]/)
  })

  it.each(SUPPORTED_LOCALES)("publishes %s metadata with its FAQ and breadcrumb as structured data", (locale) => {
    const seo = mcpPageSeo(locale)
    expect(seo.canonicalPath).toBe(locale === "en" ? "/features/mcp/" : `/${locale}/features/mcp/`)
    expect(seo.title).toContain("LobbyStack")
    expect(seo.title).toMatch(/MCP/)
    expect(seo.description?.length).toBeLessThanOrEqual(160)
    expect(seo.jsonLd?.find((item) => item["@type"] === "FAQPage")?.mainEntity).toHaveLength(getMcpFaqs(locale).length)
    expect(seo.jsonLd?.find((item) => item["@type"] === "BreadcrumbList")?.itemListElement).toHaveLength(3)
  })

  it("is a translated route with a social card", () => {
    expect(translatedBasePaths).toContain("/features/mcp/")
    for (const locale of SUPPORTED_LOCALES) expect(getRouteSeo({ locale, path: "/features/mcp/" })?.title).toBeTruthy()
    expect(publicPages.find((page) => page.path === "/features/mcp/")?.markdown).toBe("/features/mcp.md")
  })

  it.each(SUPPORTED_LOCALES)("serves a %s Markdown twin that agents can find", async (locale) => {
    const prefix = locale === "en" ? "" : `/${locale}`
    expect(markdownAlternatePath(`${prefix}/features/mcp/`)).toBe(`${prefix}/features/mcp.md`)
    const body = await (await markdownTwin(locale, "features/mcp"))?.text()
    expect(body).toContain(getMcpCopy(locale).tools.title)
    expect(body).toContain(getMcpFaqs(locale)[0]?.question)
    for (const tool of handWrittenMcpTools) expect(body).toContain(`\`${tool.name}\``)
  })
})
