import { expect, test } from "@playwright/test";
import { and, eq } from "drizzle-orm";

import { agents } from "@lobbystack/db";

import agentCopy from "../public/locales/en/agent.json" with { type: "json" };

import { migrator, removeFixtures, signUpOwner } from "./fixtures/full-stack";

// An owner picks the agent's tone on its page, and the agent keeps it.

test("an owner changes the agent's tone, and it stays after a reload", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const database = migrator();
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, "agent-tone");
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    const stored = async () => (await database.db.select({ id: agents.id, tone: agents.tone }).from(agents).where(and(eq(agents.businessId, owner.businessId), eq(agents.isDefault, true))))[0]!;
    const { id } = await stored();
    const tones = agentCopy.fields.tone;

    await page.goto(`/agents/${id}`);
    const picker = page.getByRole("combobox", { name: tones.label, exact: true });
    // A new business's agent starts warm and direct.
    await expect(picker).toContainText(tones.options.warmDirect);
    await expect(picker).toBeEnabled();
    await picker.click();
    const saved = page.waitForResponse((response) => response.url().includes(`/api/agents/${id}`) && response.request().method() === "PATCH");
    await page.getByRole("option", { name: tones.options.calm, exact: true }).click();
    expect((await saved).ok()).toBe(true);
    await expect(page.getByText(agentCopy.actions.saved, { exact: true })).toBeVisible();
    await expect.poll(async () => (await stored()).tone).toBe("calm and reassuring");

    await page.reload();
    await expect(page.getByRole("combobox", { name: tones.label, exact: true })).toContainText(tones.options.calm);
  } finally {
    await removeFixtures(database, { emails, businessIds });
    await database.pool.end();
  }
});
