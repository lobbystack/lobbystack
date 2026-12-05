import { describe, expect, it } from "vitest";

import { scoreCase } from "./benchmark";
import { knowledgeSearchCases } from "./cases.v1";
import { HIDDEN_BLOCKS, isDecorativeText, knowledgeSearchCorpus, PAGE_CODE_MARKERS } from "./corpus";

const normalized = (text: string) => text.replace(/\\([\\`*_{}[\]()#+\-.!$|<>])/g, "$1").replace(/\s+/g, " ").toLowerCase();

describe("knowledge search benchmark corpus", () => {
  const clean = knowledgeSearchCorpus({ crawled: false, dropsHiddenContent: true });
  const text = normalized([...clean.pages.map((page) => page.markdown), ...clean.entries.map((entry) => `${entry.title}\n${entry.content}`)].join("\n"));

  it("holds the website, the blog and the Help Center", () => {
    expect(clean.pages.length).toBeGreaterThan(100);
    expect(new Set(clean.pages.map((page) => page.url)).size).toBe(clean.pages.length);
    expect(clean.pages.filter((page) => page.url.startsWith("https://docs.lobbystack.com/")).length).toBeGreaterThan(50);
    expect(clean.pages.some((page) => page.markdown.startsWith("---"))).toBe(false);
  });

  // A docs or site edit that drops a case's answer fails here, before it shows as a search miss.
  it.each(knowledgeSearchCases.filter((testCase) => testCase.answers.length).map((testCase) => [testCase.id, testCase] as const))("has the answer to %s", (_, testCase) => {
    for (const group of testCase.answers) expect(group.some((answer) => text.includes(normalized(answer))), group.join(" | ")).toBe(true);
  });

  it("covers each kind of question, in 4 languages", () => {
    expect(knowledgeSearchCases.length).toBeGreaterThanOrEqual(30);
    expect(new Set(knowledgeSearchCases.map((testCase) => testCase.category))).toEqual(new Set(["call", "translated", "paraphrase", "price", "rare_term", "no_answer"]));
    expect(new Set(knowledgeSearchCases.map((testCase) => testCase.language))).toEqual(new Set(["en", "fr", "es", "sr"]));
  });

  it("puts page code in crawled Help Center pages and illustration text in pages that keep it", () => {
    const crawled = knowledgeSearchCorpus({ crawled: true, dropsHiddenContent: false });
    const docs = crawled.pages.filter((page) => page.url.startsWith("https://docs.lobbystack.com/"));
    expect(docs.every((page) => PAGE_CODE_MARKERS.test(page.markdown))).toBe(true);
    for (const block of HIDDEN_BLOCKS) expect(isDecorativeText(crawled.pages.find((page) => page.url === block.url)!.markdown)).toBe(true);
    expect(clean.pages.some((page) => PAGE_CODE_MARKERS.test(page.markdown) || isDecorativeText(page.markdown))).toBe(false);
  });
});

describe("scoreCase", () => {
  const testCase = { id: "t", category: "price" as const, language: "en" as const, question: "q", answers: [["$49 a month"], ["Elastic SIP trunk"]], forbidden: ["Setup fee $199"] };

  it("places a case at the result that completes its last answer group", () => {
    const result = scoreCase(testCase, [{ title: "a", text: "nothing" }, { title: "b", text: "Starter is \\$49 a month" }, { title: "c", text: "An Elastic SIP trunk" }], 10);
    expect(result.rank).toBe(3);
  });

  it("misses when one group isn't met, and counts junk and forbidden text", () => {
    const result = scoreCase(testCase, [{ title: "a", text: "Starter is $49 a month\nSetup fee $199" }, { title: "b", text: '{"docsConfig":{}}' }], 10);
    expect(result).toMatchObject({ rank: null, pageCode: 1, decorative: 1, forbidden: 1 });
  });
});
