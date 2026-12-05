import { validateTelemetryEvent } from "@lobbystack/telemetry";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ recordProductEvent: vi.fn() }));

vi.mock("./productEvents", () => ({ recordProductEvent: mocks.recordProductEvent, recordProductEventBestEffort: mocks.recordProductEvent }));

import { recordAgentReplyFinished } from "./agentReplyTelemetry";

const context = { db: {} as never };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("recordAgentReplyFinished", () => {
  it("records conversation.agent_reply_finished with counts and no content", async () => {
    await recordAgentReplyFinished(context, { businessId: "biz_1", conversationId: "conv_1", channel: "web_chat", finishReason: "length", visitorLeft: false, steps: 2, outputTokens: 4_000, reasoningTokens: 3_712, durationMs: 8_123.6 });

    expect(mocks.recordProductEvent).toHaveBeenCalledWith(context, {
      name: "conversation.agent_reply_finished",
      businessId: "biz_1",
      distinctId: "system:business:biz_1",
      actorType: "worker",
      properties: { conversationId: "conv_1", channel: "web_chat", finishReason: "length", visitorLeft: false, steps: 2, outputTokens: 4_000, reasoningTokens: 3_712, durationMs: 8_124 },
    });
    const { name, properties } = mocks.recordProductEvent.mock.calls[0]![1];
    expect(validateTelemetryEvent({ name, businessId: "biz_1", deploymentMode: "cloud", properties }).ok).toBe(true);
  });

  it("leaves out counts the provider didn't report", async () => {
    await recordAgentReplyFinished(context, { businessId: "biz_1", conversationId: "conv_1", channel: "sms", finishReason: "error", visitorLeft: false, durationMs: 40 });

    expect(mocks.recordProductEvent.mock.calls[0]![1].properties).toEqual({ conversationId: "conv_1", channel: "sms", finishReason: "error", visitorLeft: false, durationMs: 40 });
  });
});
