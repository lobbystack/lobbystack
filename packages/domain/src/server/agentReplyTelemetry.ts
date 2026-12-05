import { getPostHogDistinctIdForBusinessSystem } from "@lobbystack/telemetry";

import type { DomainContext } from "./context";
import { recordProductEventBestEffort } from "./productEvents";

export type AgentReplyFinished = {
  businessId: string;
  conversationId: string;
  channel: "web_chat" | "instagram" | "sms";
  /**
   * The model's reason for ending its last step, such as stop, or length when
   * the output cap cut the reply. error when the generation failed, and
   * aborted when the visitor left before the model finished.
   */
  finishReason: string;
  /** The visitor left before the reply finished: what they saw is what was saved. */
  visitorLeft: boolean;
  /** Model steps, when the generation got far enough to report them. */
  steps?: number | undefined;
  /** Output tokens across the steps, reasoning included, when the provider reports them. */
  outputTokens?: number | undefined;
  reasoningTokens?: number | undefined;
  durationMs: number;
};

/** Records how one written reply from the agent ended, with counts only: never the reply or the visitor. */
export async function recordAgentReplyFinished(context: DomainContext, input: AgentReplyFinished): Promise<void> {
  await recordProductEventBestEffort(context, {
    name: "conversation.agent_reply_finished",
    businessId: input.businessId,
    distinctId: getPostHogDistinctIdForBusinessSystem(input.businessId),
    actorType: "worker",
    properties: {
      conversationId: input.conversationId,
      channel: input.channel,
      finishReason: input.finishReason,
      visitorLeft: input.visitorLeft,
      ...(input.steps !== undefined ? { steps: input.steps } : {}),
      ...(input.outputTokens !== undefined ? { outputTokens: input.outputTokens } : {}),
      ...(input.reasoningTokens !== undefined ? { reasoningTokens: input.reasoningTokens } : {}),
      durationMs: Math.round(input.durationMs),
    },
  });
}
