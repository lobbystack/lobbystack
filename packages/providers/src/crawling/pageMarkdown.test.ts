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

  it("drops a docs site's escaped head tags and skip link, and keeps a linked heading's text", () => {
    const page = [
      "[Skip to main content](https://docs.example.com/billing#content-area)",
      "## [Navigate to header: Manage billing](https://docs.example.com/billing#manage-billing) Manage billing",
      "",
      "Open **Settings** > **Plan and billing** to see the current plan.",
      "",
      '\\\\u003cmeta data-mint-head property=\\\\"og:title\\\\" content=\\\\"Manage billing\\\\">\\\\u003cmeta data-mint-head name=\\\\"twitter:image:width\\\\" content=\\\\"1200\\\\">\\\\u003clink data-mint-head rel=\\\\"canonical\\\\" href=\\\\"https://docs.example.com/billing\\\\">',
      '<meta name="description" content="Billing"><link rel="icon" href="/favicon.ico"><meta property="og:image" content="/og.png">',
    ].join("\n");
    expect(cleanPageMarkdown(page)).toBe("## Manage billing\n\nOpen **Settings** > **Plan and billing** to see the current plan.");
  });

  it("keeps prose that names a few tags", () => {
    const line = "Paste the snippet before the closing </body> tag, or inside a <div> on the page where you want the chat button to show for visitors.";
    expect(cleanPageMarkdown(line)).toBe(line);
  });

  it("reads a long line of unclosed tags quickly", () => {
    const line = "<a href ".repeat(200_000);
    const startedAt = performance.now();
    cleanPageMarkdown(line);
    expect(performance.now() - startedAt).toBeLessThan(2000);
  });
});
