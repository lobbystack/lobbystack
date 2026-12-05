import { readFileSync } from "node:fs";

import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";

import { SCRAPE_OPTIONS } from "./firecrawl";
import { cleanPageMarkdown } from "./pageMarkdown";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

/** A page's text after removing what the selectors match, each element with everything inside it, as Firecrawl's excludeTags does. */
function textWithout(html: string, selectors: readonly string[]): string {
  const { document } = new JSDOM(html).window;
  for (const selector of selectors) for (const element of document.querySelectorAll(selector)) element.remove();
  return (document.body.textContent ?? "").replace(/\s+/g, " ");
}

// Accordions, tabs and carousels mark closed panels and inactive slides
// aria-hidden, and modal libraries mark the whole page while a popup is open.
const HIDDEN_TEXT = [
  ["jquery-ui-accordion.html", "Sed non urna. Donec et ante."],
  ["jquery-ui-accordion.html", "Nam enim risus, molestie et, porta ac"],
  ["hidden-panels.html", "We bill Sun Life, Manulife and Canada Life directly."],
  ["hidden-panels.html", "Free parking is behind the clinic on Elm Street."],
  ["hidden-panels.html", "Children's checkups cost 85 dollars."],
  ["hidden-panels.html", "We are open Monday to Friday"],
] as const;

describe("what a website read keeps of a page's hidden panels", () => {
  it.each(HIDDEN_TEXT)("keeps %s's text: %s", (name, text) => {
    expect(textWithout(fixture(name), SCRAPE_OPTIONS.excludeTags)).toContain(text);
  });

  it("would lose every closed panel to an aria-hidden selector", () => {
    for (const [name, text] of HIDDEN_TEXT) expect(textWithout(fixture(name), [...SCRAPE_OPTIONS.excludeTags, '[aria-hidden="true"]'])).not.toContain(text);
  });

  // jquery-ui-accordion.md is what Firecrawl returned for the accordion demo with these options, and jquery-ui-accordion.html the page as it rendered it, without its scripts and stylesheets.
  it("keeps every accordion section through the page cleaner", () => {
    const markdown = cleanPageMarkdown(fixture("jquery-ui-accordion.md"));
    for (const heading of ["### Section 1", "### Section 2", "### Section 3", "### Section 4"]) expect(markdown).toContain(heading);
    expect(markdown).toContain("Sed non urna.");
    expect(markdown).toContain("Nam enim risus");
    expect(markdown.length).toBeGreaterThan(1200);
  });
});
