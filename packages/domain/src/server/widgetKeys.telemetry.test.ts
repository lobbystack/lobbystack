import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ recordProductEventInTransaction: vi.fn() }));

vi.mock("./productEvents", () => ({ recordProductEventInTransaction: mocks.recordProductEventInTransaction }));

import { insertWidgetKeyInTransaction } from "./widgetKeys";

const businessId = "00000000-0000-4000-8000-000000000001";
const secondAgentId = "00000000-0000-4000-8000-000000000003";

/** A transaction that inserts the key and answers the agent lookup with `isDefault`. */
function transaction(row: { agentId: string | null }, isDefault?: boolean) {
  const insert = vi.fn(() => ({ values: () => ({ returning: async () => [{ id: "key-row", businessId, ...row }] }) }));
  const select = vi.fn(() => ({ from: () => ({ where: () => ({ limit: async () => isDefault === undefined ? [] : [{ isDefault }] }) }) }));
  return { tx: { insert, select } as never, insert, select };
}

const input = { businessId, label: "Main website", allowedOrigins: ["https://shop.example", "https://www.shop.example"], config: {} };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recordProductEventInTransaction.mockResolvedValue("event-1");
});

describe("widget key telemetry", () => {
  it("records integration.widget_created on the transaction that creates a key for the default agent", async () => {
    const { tx, insert, select } = transaction({ agentId: "00000000-0000-4000-8000-000000000002" });

    const { key } = await insertWidgetKeyInTransaction(tx, { ...input, source: "dashboard" });

    expect(mocks.recordProductEventInTransaction).toHaveBeenCalledWith(tx, {
      name: "integration.widget_created",
      businessId,
      distinctId: `system:business:${businessId}`,
      properties: { source: "dashboard", primaryAgent: true, allowedOriginCount: 2 },
    });
    expect(insert.mock.invocationCallOrder[0]).toBeLessThan(mocks.recordProductEventInTransaction.mock.invocationCallOrder[0]!);
    // A key made without an agent answers as the default agent, so it needs no lookup.
    expect(select).not.toHaveBeenCalled();
    // The event never carries the key, its label or its origins.
    const sent = JSON.stringify(mocks.recordProductEventInTransaction.mock.calls[0]![1]);
    for (const secret of [key, "Main website", "shop.example"]) expect(sent).not.toContain(secret);
  });

  it("says when the key answers as another agent", async () => {
    const { tx } = transaction({ agentId: secondAgentId }, false);

    await insertWidgetKeyInTransaction(tx, { ...input, agentId: secondAgentId, allowedOrigins: [], source: "dashboard" });

    expect(mocks.recordProductEventInTransaction).toHaveBeenCalledWith(tx, expect.objectContaining({ properties: { source: "dashboard", primaryAgent: false, allowedOriginCount: 0 } }));
  });

  it("records keys the API makes too", async () => {
    const { tx } = transaction({ agentId: null });

    await insertWidgetKeyInTransaction(tx, { ...input, source: "api" });

    expect(mocks.recordProductEventInTransaction).toHaveBeenCalledWith(tx, expect.objectContaining({ properties: expect.objectContaining({ source: "api" }) }));
  });

  it("records nothing when the key isn't created", async () => {
    const tx = { insert: () => ({ values: () => ({ returning: async () => [] }) }) } as never;

    await expect(insertWidgetKeyInTransaction(tx, { ...input, source: "dashboard" })).rejects.toThrow("A widget key could not be created.");

    expect(mocks.recordProductEventInTransaction).not.toHaveBeenCalled();
  });
});
