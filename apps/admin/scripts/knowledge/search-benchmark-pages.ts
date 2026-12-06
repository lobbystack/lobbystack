// Writes the marketing pages the knowledge search benchmark reads
// (packages/domain/src/evals/knowledgeSearch) as their Markdown twins. The blog
// and the Help Center are read from their files, so only these are copied.
// Run with `pnpm knowledge:benchmark:pages` after a page's copy changes.
import { writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { markdownTwin, markdownTwinPaths } from "@/marketing/markdown-twins"
import { landingPageMarkdown, seoLandingPages } from "@/marketing/lib/seo-landing-pages"

const SITE = "https://lobbystack.com"
// Index pages and the calculator, which hold little a caller asks about.
const SKIPPED = new Set(["changelog", "blog", "docs/api", "missed-call-revenue-calculator/index"])

const pages: Array<{ url: string; title: string; markdown: string }> = []
for (const path of await markdownTwinPaths("en")) {
  if (path.startsWith("blog/") || SKIPPED.has(path)) continue
  const response = await markdownTwin("en", path)
  if (!response) continue
  const text = await response.text()
  const title = /^title:\s*"?(.*?)"?\s*$/m.exec(text)?.[1] ?? path
  // A twin's body can open with front matter of its own after the response's.
  const body = text.replace(/^(?:---\n[\s\S]*?\n---\n\s*)+/, "").trim()
  pages.push({ url: `${SITE}/${path === "index" ? "" : path}`, title, markdown: body })
}
for (const page of seoLandingPages) {
  if (pages.some((existing) => existing.url === `${SITE}${page.path.replace(/\/$/, "")}`)) continue
  const markdown = landingPageMarkdown(page).trim()
  // The page shows its questions; the twin leaves out those of pages that aren't a trade's.
  const missing = page.faqs.filter((faq) => !markdown.includes(faq.question))
  const faqs = missing.length ? `\n\n## ${page.faqHeading ?? "Frequently asked questions"}\n\n${missing.map((faq) => `### ${faq.question}\n\n${faq.answer}`).join("\n\n")}` : ""
  pages.push({ url: `${SITE}${page.path.replace(/\/$/, "")}`, title: page.title, markdown: `${markdown}${faqs}` })
}
const target = fileURLToPath(new URL("../../../../packages/domain/src/evals/knowledgeSearch/marketingPages.v1.json", import.meta.url))
writeFileSync(target, `${JSON.stringify(pages, null, 1)}\n`)
console.log(`Wrote ${pages.length} pages to ${target}`)
