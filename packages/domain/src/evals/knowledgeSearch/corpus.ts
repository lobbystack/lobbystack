import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import marketingPages from "./marketingPages.v1.json" with { type: "json" };

/**
 * The knowledge search benchmark's corpus: LobbyStack's own website and Help
 * Center as a business importing them would hold them. The Help Center and
 * the blog are read from their files in the repo, and the marketing pages
 * from marketingPages.v1.json, their Markdown twins.
 *
 * A website read returns a page as the crawler wrote it, so with `crawled`
 * the corpus also holds what crawls left in pages: a Help Center page's
 * framework data, theme CSS and head tags, as the LobbyStack business's index
 * stored them before page text was cleaned, and the text of illustrations a
 * page hides from screen readers with aria-hidden.
 */
export type BenchmarkPage = { url: string; title: string; markdown: string };

/** A text entry or FAQ the business wrote, as the snapshot holds it. */
export type BenchmarkEntry = { id: string; title: string; content: string; priority: number };

/** Text a page draws inside an aria-hidden illustration, and the heading it follows. */
export type HiddenBlock = { url: string; after: string; text: string };

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const DOCS_SITE = "https://docs.lobbystack.com";
const SITE = "https://lobbystack.com";

/** Lines that only page code holds, which a passage the agent reads should never contain. */
export const PAGE_CODE_MARKERS = /_jsx|data-mint-head|compiledSource|docsConfig|"@context"|sidebarTitle|!important|\\u003c|feature_enabled/;

/**
 * The illustrations' text on the LobbyStack site as a crawl reads it, since
 * reads keep aria-hidden content: sample prices and screens drawn for show.
 * The white-label page's sample partner packages are the ones a caller heard
 * as LobbyStack's prices.
 */
export const HIDDEN_BLOCKS: HiddenBlock[] = [
  { url: `${SITE}/white-label`, after: "# ", text: "Essentials$149/mo\n\nPlus$249/mo\n\nPro$449/mo\n\nPackages\n\nOne time\n\nSetup fee $199" },
  { url: `${SITE}/features/notifications`, after: "# ", text: "HPHarbor PlumbingYou're booked for Tue 3:00 PM. Reply STOP to opt out.The day beforeReminder: your visit is tomorrow at 3:00 PM.Confirmed" },
  { url: `${SITE}/features/knowledge`, after: "# ", text: "Knowledge sourcesWebsiteSyncedServices and pricesHoursPolicies (PDF)\n\nReady to answer callers" },
];

/** Whether a passage holds text from one of HIDDEN_BLOCKS. */
export function isDecorativeText(text: string): boolean {
  return HIDDEN_BLOCKS.some((block) => block.text.split("\n\n").some((line) => line.length > 8 && text.includes(line)));
}

/**
 * The business's own entries, written from the Help Center's facts. Entries
 * have no address, and the agent reads them after the passages.
 */
export const BENCHMARK_ENTRIES: BenchmarkEntry[] = [
  { id: "entry-partner-roles", title: "Partner team roles", content: "A white-label partner's console has three roles. Owners can do everything, including billing, payments and naming other owners. Admins create and release businesses and manage packages, templates and branding. Members open businesses and make demos, and they don't see prices.", priority: 0 },
  { id: "entry-trial", title: "Is there a free trial?", content: "Yes. The Free plan includes 15 browser test minutes and 50 website chats a month with no credit card, and Starter and Pro come with a 14-day money-back guarantee.", priority: 0 },
  { id: "entry-open-source", title: "Is LobbyStack open source?", content: "Yes. LobbyStack is open source under the MIT License. You can use LobbyStack Cloud or run it on your own servers.", priority: 0 },
  { id: "entry-affiliates", title: "Do you pay referral commissions?", content: "The affiliate program pays 20% commission for the first 12 months on each paying customer you refer, and referred customers get 5% off.", priority: 0 },
  { id: "entry-existing-number", title: "Can I keep my business number?", content: "Yes. Forward your existing business line to your LobbyStack number, and callers keep dialing the number they know.", priority: 0 },
  { id: "entry-support", title: "How do I get help?", content: "Free plans get community support. Starter includes email support, and Pro includes priority email support.", priority: 0 },
];

function frontmatter(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!match) return { fields: {}, body: text };
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const field = /^(\w+):\s*"?(.*?)"?\s*$/.exec(line);
    if (field) fields[field[1]!] = field[2]!;
  }
  return { fields, body: text.slice(match[0].length) };
}

function filesUnder(directory: string, extension: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return filesUnder(path, extension);
    return entry.name.endsWith(extension) ? [path] : [];
  }).sort();
}

/**
 * A line of MDX with its components' tags dropped in one pass: an imported
 * snippet's tag becomes the snippet, a component's title stays as bold text,
 * and other tags go.
 */
function componentText(line: string, imports: ReadonlyMap<string, string>): string {
  let text = "";
  for (let index = 0; index < line.length;) {
    const end = line.indexOf(">", index);
    const opensTag = line[index] === "<" && /[A-Za-z/]/.test(line[index + 1] ?? "") && end !== -1;
    if (!opensTag) {
      text += line[index];
      index += 1;
      continue;
    }
    const tag = line.slice(index + 1, end);
    const name = tag.replace(/^\//, "").split(/[\s/]/)[0] ?? "";
    const titleAt = tag.indexOf('title="');
    if (tag.endsWith("/") && imports.has(name)) text += imports.get(name);
    else if (titleAt !== -1 && /^[A-Z]/.test(name)) text += `\n**${tag.slice(titleAt + 7, tag.indexOf('"', titleAt + 7))}**\n`;
    index = end + 1;
  }
  return text;
}

/**
 * A Help Center page as its site shows it: snippets in place, components'
 * titles kept as text and their tags dropped, imports gone. Fenced code stays.
 */
function mdxText(source: string): string {
  const imports = new Map<string, string>();
  const lines: string[] = [];
  let fenced = false;
  for (const line of source.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const imported = fenced ? null : /^import (\w+) from "(\/snippets\/[^"]+)";?\s*$/.exec(line);
    if (imported) {
      imports.set(imported[1]!, mdxText(frontmatter(readFileSync(join(ROOT, "mintlify", imported[2]!), "utf8")).body));
      continue;
    }
    if (fenced) {
      lines.push(line);
      continue;
    }
    lines.push(componentText(line, imports));
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** English Help Center pages, without the API reference's generated pages. */
function helpCenterPages(): BenchmarkPage[] {
  const directory = join(ROOT, "mintlify");
  return filesUnder(directory, ".mdx").flatMap((path) => {
    const page = relative(directory, path).replace(/\.mdx$/, "");
    if (/^(fr|es|sr|snippets|api-reference|node_modules)\//.test(page) || /^[A-Z]/.test(page)) return [];
    const { fields, body } = frontmatter(readFileSync(path, "utf8"));
    const title = fields.title ?? page;
    const text = mdxText(body);
    if (!text) return [];
    return [{ url: page === "introduction" ? `${DOCS_SITE}/` : `${DOCS_SITE}/${page}`, title, markdown: `# ${title}\n\n${fields.description ? `${fields.description}\n\n` : ""}${text}` }];
  });
}

/** English blog posts, without the ones written about other companies' products. */
function blogPages(): BenchmarkPage[] {
  const directory = join(ROOT, "apps/admin/content/blog");
  return readdirSync(directory).filter((name) => name.endsWith(".md") && !/alternative|^best-/.test(name)).sort().map((name) => {
    const { fields, body } = frontmatter(readFileSync(join(directory, name), "utf8"));
    const title = fields.title ?? name;
    return { url: `${SITE}/blog/${name.replace(/\.md$/, "")}`, title, markdown: `# ${title}\n\n${body.trim()}` };
  });
}

function helpCenterNavigation(): unknown {
  const config = JSON.parse(readFileSync(join(ROOT, "mintlify/docs.json"), "utf8")) as { navigation: { languages: Array<{ language: string; groups: Array<{ group: string; pages?: unknown[] }> }> } };
  const english = config.navigation.languages.find((language) => language.language === "en") ?? config.navigation.languages[0]!;
  const titles = new Map(helpCenterPages().map((page) => [page.url.slice(DOCS_SITE.length + 1), page.title]));
  const pageEntry = (page: unknown): unknown => typeof page === "string" ? { title: titles.get(page) ?? page, sidebarTitle: (titles.get(page) ?? page).split(" ").slice(-2).join(" "), href: `/${page}` } : page;
  return english.groups.map((group) => ({ group: group.group, pages: (group.pages ?? []).map(pageEntry) }));
}

/** Escapes text the way a crawler's Markdown escapes it: underscores and brackets. */
function markdownEscaped(text: string): string {
  return text.replace(/[_[\]]/g, (character) => `\\${character}`);
}

/**
 * A Help Center page as the LobbyStack business's index stored it before page
 * text was cleaned: linked headings and the page's text, then the docs site's
 * theme CSS, head tags, navigation data and compiled page source, each on a
 * line of its own. The shapes copy that index's chunks.
 */
function crawledHelpCenterPage(page: BenchmarkPage, navigation: unknown): BenchmarkPage {
  const slug = (heading: string) => heading.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const text = page.markdown.replace(/^(#{2,6}) (.+)$/gm, (_, hashes: string, heading: string) => `${hashes} [Navigate to header: ${heading}](${page.url}#${slug(heading)}) ${heading}`);
  const paragraphs = page.markdown.split(/\n{2,}/).filter((paragraph) => !paragraph.startsWith("#"));
  const description = paragraphs[0] ?? "";
  const head = [
    `<meta data-mint-head property="og:title" content="${page.title}">`,
    `<meta data-mint-head property="og:description" content="${description.slice(0, 160)}">`,
    `<meta data-mint-head name="twitter:image:width" content="1200"><meta data-mint-head name="apple-mobile-web-app-title" content="LobbyStack">`,
    `<link data-mint-head rel="canonical" href="${page.url}"><link data-mint-head rel="alternate" hreflang="x-default" href="${page.url}">`,
  ].join("");
  const css = `#navbar a[href*="github.com/lobbystack/lobbystack"] span,#navbar *:has(>a[href*="github.com/lobbystack/lobbystack"]) p{display:none!important}#navbar .nav-tabs-item,#navbar .nav-tabs-item *,nav-tabs-item{font-weight:400!important}[data-testid="primary-header-button"]:empty::before{content:"Try for free"}`;
  const compiled = `"use strict";const{Fragment:_Fragment,jsx:_jsx,jsxs:_jsxs}=arguments[0];function _createMdxContent(props){const _components={a:"a",p:"p",li:"li",...props.components};return _jsxs(_Fragment,{children:[${paragraphs.map((paragraph) => `_jsx(_components.p,{children:${JSON.stringify(paragraph)}})`).join(",\\n")}]})}\\nfunction MDXContent(props = {}) {\\n const {wrapper: MDXLayout} = {\\n ...props.components\\n };\\n return MDXLayout ? _jsx(MDXLayout, {\\n ...props,\\n children: _jsx(_createMdxContent, {\\n ...props\\n })\\n }) : _createMdxContent(props);\\n}\\nreturn {\\n default: MDXContent\\n};`;
  const config = { docsConfig: { theme: "almond", $schema: "https://mintlify.com/docs.json", name: "LobbyStack", description: "Help Center and developer documentation for LobbyStack.", navigation }, head: JSON.stringify(head).slice(1, -1).replace(/</g, "\\u003c") };
  const data = { page: { pagePath: page.url.slice(DOCS_SITE.length + 1), pageMetadata: { title: page.title, description, href: page.url.slice(DOCS_SITE.length) }, mdx: { mdxSource: { compiledSource: compiled, frontmatter: {}, scope: {} } } } };
  const schema = { "@context": "https://schema.org", "@graph": [{ "@type": "Organization", "@id": `${DOCS_SITE}/#organization`, name: "LobbyStack", url: DOCS_SITE }, { "@type": "BreadcrumbList", itemListElement: [{ "@type": "ListItem", position: 1, name: "LobbyStack", item: DOCS_SITE }, { "@type": "ListItem", position: 2, name: page.title, item: page.url }] }] };
  const flags = { flags: ["turbopuffer-dual-write", "approve-review-flow", "editor-metadata"].map((name) => ({ name, enabled: true, variant: { name: "disabled", enabled: false, feature_enabled: true }, impressionData: false })) };
  return {
    ...page,
    markdown: [
      `[Skip to main content](${page.url}#content-area)`,
      text,
      "Ctrl+I",
      markdownEscaped(css),
      ` ${markdownEscaped(JSON.stringify(config))}`,
      markdownEscaped(JSON.stringify(JSON.stringify(head).slice(1, -1).replace(/</g, "\\u003c")).slice(1, -1)),
      ` ${markdownEscaped(JSON.stringify(data))}`,
      markdownEscaped(JSON.stringify(schema)),
      markdownEscaped(JSON.stringify(flags)),
    ].join("\n\n"),
  };
}

/** Puts a page's hidden illustration text after the first line that starts with `after`, as a crawl that keeps aria-hidden content writes it. */
function withHiddenText(page: BenchmarkPage): BenchmarkPage {
  let markdown = page.markdown;
  for (const block of HIDDEN_BLOCKS.filter((candidate) => candidate.url === page.url)) {
    const lines = markdown.split("\n");
    const at = lines.findIndex((line) => line.startsWith(block.after));
    lines.splice(at + 1, 0, "", block.text, "");
    markdown = lines.join("\n");
  }
  return { ...page, markdown };
}

export type CorpusOptions = {
  /** Help Center pages as a crawl returns them, with their page code. */
  crawled: boolean;
  /** Whether a crawl drops aria-hidden content; without, the illustrations' text stays in their pages. */
  dropsHiddenContent: boolean;
};

export function knowledgeSearchCorpus(options: CorpusOptions): { pages: BenchmarkPage[]; entries: BenchmarkEntry[] } {
  const navigation = options.crawled ? helpCenterNavigation() : null;
  const docs = helpCenterPages().map((page) => options.crawled ? crawledHelpCenterPage(page, navigation) : page);
  const marketing = (marketingPages as BenchmarkPage[]).map((page) => options.dropsHiddenContent ? page : withHiddenText(page));
  return { pages: [...marketing, ...blogPages(), ...docs], entries: BENCHMARK_ENTRIES };
}
