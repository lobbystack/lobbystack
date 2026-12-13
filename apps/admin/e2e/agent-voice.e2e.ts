import { expect, test } from "@playwright/test";
import { and, eq } from "drizzle-orm";

import { agents } from "@lobbystack/db";

import agentCopy from "../public/locales/en/agent.json" with { type: "json" };

import { migrator, removeFixtures, signUpOwner } from "./fixtures/full-stack";

// An owner picks a voice recorded in French for the agent, and the agent keeps it.

test("an owner picks a native French voice, and it stays after a reload", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const database = migrator();
  const emails: string[] = [];
  const businessIds: string[] = [];
  try {
    const owner = await signUpOwner(database, page, testInfo, "agent-voice");
    emails.push(owner.email);
    businessIds.push(owner.businessId);
    const stored = async () => (await database.db.select({ id: agents.id, voice: agents.voice }).from(agents).where(and(eq(agents.businessId, owner.businessId), eq(agents.isDefault, true))))[0]!;
    const { id, voice: startVoice } = await stored();
    const copy = agentCopy.fields.voice;

    await page.goto(`/agents/${id}`);
    await page.getByRole("button", { name: copy.change, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: copy.dialog.title });
    const brise = dialog.getByRole("button", { name: /^Brise/ });
    // The list shows the accent the voice was recorded in, and offers no clip until one is recorded.
    await expect(brise).toContainText(copy.accent.fr);
    await expect(dialog.getByRole("button", { name: copy.play.replace("{{voice}}", "Brise"), exact: true })).toHaveCount(0);
    await brise.click();
    const saved = page.waitForResponse((response) => response.url().includes(`/api/agents/${id}`) && response.request().method() === "PATCH");
    await dialog.getByRole("button", { name: copy.dialog.use, exact: true }).click();
    expect((await saved).ok()).toBe(true);
    await expect.poll(async () => (await stored()).voice).toBe("brise");
    expect(startVoice).not.toBe("brise");

    await page.reload();
    await expect(page.getByText(`Brise · ${copy.accent.fr}`, { exact: true })).toBeVisible();
  } finally {
    await removeFixtures(database, { emails, businessIds });
    await database.pool.end();
  }
});
