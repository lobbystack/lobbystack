import { describe, expect, it } from "vitest";

import { cleanPageMarkdown } from "./pageMarkdown";

// A docs page as a Mintlify site's scrape can return it: the content, plus
// the theme script, the framework's page data and its search index inline.
const MINTLIFY_PAGE = [
  "(function(a,b,c){try{let d=localStorage.getItem(a);if(d===null){d=c}document.documentElement.classList.add(d)}catch(e){}})(\"isDarkMode\",\"theme\",\"light\");",
  "",
  "# Quickstart",
  "",
  "Connect your first phone number in five minutes.",
  "",
  "self.__next_f.push([1,\"5:[\\\"$\\\",\\\"$L1a\\\",null,{\\\"children\\\":[\\\"$\\\",\\\"$L1b\\\",null,{\\\"page\\\":\\\"quickstart\\\"}]}]\\n\"])",
  "",
  "## Install the CLI",
  "",
  "```bash",
  "npm install -g lobbystack",
  "const key = process.env.LOBBYSTACK_KEY; if (!key) { throw new Error(\"Set a key\"); }",
  "```",
  "",
  "{\"props\":{\"pageProps\":{\"mdxSource\":{\"compiledSource\":\"x\"},\"pageMetadata\":{\"title\":\"Quickstart\",\"href\":\"/quickstart\"},\"navigation\":[]}}}",
  "",
  "!function(){var e=window.mintlify||{};e.config={search:{prompt:\"Search\"}};window.mintlify=e}();",
  "",
  `${"eyJ0aXRsZSI6IlF1aWNrc3RhcnQiLCJjb250ZW50IjoiQ29ubmVjdCJ9".repeat(6)}`,
  "",
  "Then sign in with `lobbystack login`.",
].join("\n");

describe("cleanPageMarkdown", () => {
  it("drops a Mintlify page's inline script, page data and blobs, and keeps its text and fenced code", () => {
    expect(cleanPageMarkdown(MINTLIFY_PAGE)).toBe([
      "# Quickstart",
      "",
      "Connect your first phone number in five minutes.",
      "",
      "## Install the CLI",
      "",
      "```bash",
      "npm install -g lobbystack",
      "const key = process.env.LOBBYSTACK_KEY; if (!key) { throw new Error(\"Set a key\"); }",
      "```",
      "",
      "Then sign in with `lobbystack login`.",
    ].join("\n"));
  });

  it("keeps prose that mentions code, a table, and a long sentence", () => {
    const page = [
      "Call `lobbystack.init({ key })` once; then every request is signed.",
      "",
      "| Plan | Monthly | Annual |",
      "| --- | --- | --- |",
      "| Starter | $49 | $470 |",
      "",
      `${"Our receptionist answers calls, books appointments and takes messages for the team. ".repeat(5)}`,
    ].join("\n");
    expect(cleanPageMarkdown(page)).toBe(page.trim());
  });
});
