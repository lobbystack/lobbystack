import { readdirSync, readFileSync } from "node:fs"
import { billingPlanCatalog } from "@lobbystack/shared"
import { describe, expect, it } from "vitest"

import {
  featuresMarkdown,
  markdownAlternatePath,
  mcpServerCard,
  pricingMarkdown,
} from "./agent-discovery"

describe("markdownAlternatePath", () => {
  it("does not advertise missing Markdown alternates for solution pages", () => {
    expect(
      markdownAlternatePath("/solutions/self-hosted-ai-receptionist/")
    ).toBeUndefined()
    expect(
      markdownAlternatePath("/fr/solutions/self-hosted-ai-receptionist/")
    ).toBeUndefined()
  })

  it("keeps Markdown alternates that have generated routes", () => {
    expect(markdownAlternatePath("/about/")).toBe("/about.md")
    expect(markdownAlternatePath("/blog/ai-receptionist-savings/")).toBe(
      "/blog/ai-receptionist-savings.md"
    )
  })
})

describe("featuresMarkdown", () => {
  it("distinguishes the Free browser-only plan from paid telephone features", () => {
    const everyPlan = featuresMarkdown.split("## Every Plan Includes\n\n")[1]
    expect(everyPlan).toContain("Free includes 15 browser test minutes and 50 website chats a month with no phone number.")
    expect(everyPlan).toContain("Starter and Pro include a dedicated telephone number for inbound phone calls and call transfers, plus a 14-day money-back guarantee.")
    expect(everyPlan).not.toMatch(/Every plan includes[^\n]*\b(outbound calls|transfers|telephone call answering)\b/)
    expect(everyPlan).toContain("Free takes 2 calls at once, Starter 10, and Pro has no limit.")
  })
})

describe("pricingMarkdown", () => {
  it("lists each plan's limit on calls at once", () => {
    expect(pricingMarkdown).toMatch(/\| Free \|[^\n]*2 calls at once \|/)
    expect(pricingMarkdown).toMatch(/\| Starter \|[^\n]*10 calls at once \|/)
    expect(pricingMarkdown).toMatch(/\| Pro \|[^\n]*no limit on calls at once \|/)
  })
})

describe("Markdown twins", () => {
  // Free and Starter limit calls at once, so no twin may say every plan is unlimited.
  it.each(["en", "fr", "es", "sr"])("never call calls at once unlimited on every plan in %s", (locale) => {
    const dir = new URL(`../markdown-twins/${locale}/`, import.meta.url)
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".ts"))) {
      const text = readFileSync(new URL(file, dir), "utf8")
      expect(text, file).not.toMatch(/unlimited (concurrent|simultaneous)|simultanés illimités|simultáneas ilimitadas|neograničen broj istovremenih/i)
    }
  })
})

describe("webmcp.js", () => {
  const script = readFileSync(
    new URL("../../../public/webmcp.js", import.meta.url),
    "utf8"
  )

  it("registers every tool the MCP server card lists", () => {
    const registered = [...script.matchAll(/name: "(get-[a-z-]+)"/g)].map(
      (match) => match[1]
    )
    expect(mcpServerCard.capabilities.tools.map((tool) => tool.name)).toEqual(
      registered
    )
  })

  it("reports the billing catalog's knowledge storage limits", () => {
    const storageMb = [...script.matchAll(/knowledgeStorageMb: (\d+)/g)].map(
      (match) => Number(match[1])
    )
    expect(storageMb).toEqual(
      (["free_cloud", "starter", "pro"] as const).map(
        (plan) => billingPlanCatalog[plan].knowledgeStorageBytes / 1024 / 1024
      )
    )
  })

  it("reports the billing catalog's limits on calls at once", () => {
    const limits = [...script.matchAll(/concurrentCalls: (\d+|null)/g)].map(
      (match) => (match[1] === "null" ? null : Number(match[1]))
    )
    expect(limits).toEqual(
      (["free_cloud", "starter", "pro"] as const).map(
        (plan) => billingPlanCatalog[plan].concurrentCalls
      )
    )
    expect(script).not.toMatch(/unlimited concurrent/i)
  })
})
