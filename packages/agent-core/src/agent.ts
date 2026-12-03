import { Output, ToolLoopAgent, wrapLanguageModel, type LanguageModel, type OutputInterface, type StopCondition, type ToolSet } from "ai";

import { isWrittenChannel } from "@lobbystack/shared";

import { toolUse } from "./capabilities";
import { completeSentencesMiddleware } from "./completeSentences";
import { buildAgentInstructions } from "./instructions";
import { directToolAnswer } from "./live/directAnswer";
import { LIVE_ANSWER_SCHEMA } from "./live/messageOffer";
import { createAgentTools, type AgentToolContext } from "./tools";

/** Its result's output is a LIVE_ANSWER_SCHEMA object when built with structuredLiveAnswers, and plain text otherwise. */
export type ConversationAgent = ToolLoopAgent<never, ToolSet, Record<string, unknown>, OutputInterface>;

/**
 * A text chat's cap on each model step's output, so no reply runs long even
 * when a visitor talks the model past its instructions. OpenAI counts
 * reasoning tokens toward it, so it leaves room for high reasoning; the
 * instructions keep the visible reply to about 100 words.
 */
export const WEB_CHAT_MAX_OUTPUT_TOKENS = 4_000;

export function createConversationAgent(input: {
  model: LanguageModel;
  context: AgentToolContext;
  extraInstructions?: string;
  /**
   * Live calls only: stop as soon as a step's tool results can be spoken as
   * they are (see live/directAnswer.ts). GPT-Live phrases them, so the agent
   * skips the model step that would only reword them.
   */
  directToolAnswers?: boolean;
  /**
   * Live calls only: return each answer as LIVE_ANSWER_SCHEMA, with the next
   * step in its own field, so the call controller can drop a repeated message
   * offer (see live/messageOffer.ts).
   */
  structuredLiveAnswers?: boolean;
  /**
   * Called after a step where a tool changed something, such as saving a
   * message or booking. It fires before any later failure, so a job can tell
   * that running the agent again would do the change twice.
   */
  onAction?: () => void;
}): ConversationAgent {
  // One lookup, maybe a second, then the answer. Voice callers are waiting.
  // A step that only saves an unanswered question isn't a lookup, so it gets
  // a step of its own on top: saving never costs the reply.
  const stopWhen: Array<StopCondition<ToolSet>> = [({ steps }) => steps.length >= stepBudget(steps), ({ steps }) => repliedWhileSaving(steps.at(-1))];
  if (input.directToolAnswers) stopWhen.push(({ steps }) => directToolAnswer(steps.at(-1)) !== undefined);
  const tools = createAgentTools(input.context);
  const written = isWrittenChannel(input.context.channel);
  return new ToolLoopAgent({
    // A written reply cut by the output cap keeps only its complete sentences.
    // A model given by name can't be wrapped; every caller passes a model object.
    model: written && typeof input.model !== "string" ? wrapLanguageModel({ model: input.model, middleware: completeSentencesMiddleware }) : input.model,
    instructions: [buildAgentInstructions(input.context.snapshot, input.context), input.extraInstructions].filter(Boolean).join("\n\n"),
    tools,
    stopWhen,
    ...(input.structuredLiveAnswers ? { output: Output.object({ name: "live_answer", schema: LIVE_ANSWER_SCHEMA }) } : {}),
    // A chat, a text or an Instagram message needs text to send, and a step
    // that ends on a tool call has none. So the last step can only save the
    // question or write, and the step after a save can only write.
    ...(written ? { maxOutputTokens: WEB_CHAT_MAX_OUTPUT_TOKENS, prepareStep: ({ steps, stepNumber }: { steps: ReadonlyArray<AgentStep>; stepNumber: number }) => lastStepTools(steps, stepNumber, SAVE_TOOL in tools) } : {}),
    ...(input.onAction ? { onStepEnd: ({ toolResults }: { toolResults: ReadonlyArray<{ toolName: string; output: unknown }> }) => { if (toolResults.some(changedSomething)) input.onAction?.(); } } : {}),
  });
}

const LOOKUP_STEPS = 4;
const SAVE_TOOL = "saveUnansweredQuestion";

type AgentStep = { text: string; toolCalls: ReadonlyArray<{ toolName: string }> };

/** A step whose only tool calls save an unanswered question. */
function savedOnly(step: AgentStep | undefined): boolean {
  return Boolean(step?.toolCalls.length) && step!.toolCalls.every((call) => call.toolName === SAVE_TOOL);
}

/** The lookup steps, plus one for saving the question. */
function stepBudget(steps: ReadonlyArray<AgentStep>): number {
  return LOOKUP_STEPS + (steps.some(savedOnly) ? 1 : 0);
}

/** The model saved the question and wrote its reply in the same step. */
function repliedWhileSaving(step: AgentStep | undefined): boolean {
  return savedOnly(step) && step!.text.trim() !== "";
}

/** The tools a written reply's last step may still call: only the save, once. */
function lastStepTools(steps: ReadonlyArray<AgentStep>, stepNumber: number, canSave: boolean): { toolChoice: "none" } | { activeTools: string[] } | undefined {
  if (stepNumber < stepBudget(steps) - 1) return undefined;
  return canSave && !steps.some(savedOnly) ? { activeTools: [SAVE_TOOL] } : { toolChoice: "none" };
}

// A tool that answers { ok: false } refused before it changed anything.
function changedSomething(result: { toolName: string; output: unknown }): boolean {
  return toolUse(result.toolName).kind === "action" && (result.output as { ok?: unknown } | null)?.ok !== false;
}
