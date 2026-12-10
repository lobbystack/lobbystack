import { Output, ToolLoopAgent, wrapLanguageModel, type Agent, type LanguageModel, type OutputInterface, type StopCondition, type ToolSet } from "ai";

import { isWrittenChannel } from "@lobbystack/shared";

import { agentCapabilities, toolUse } from "./capabilities";
import { completeSentencesMiddleware } from "./completeSentences";
import { buildAgentInstructions } from "./instructions";
import { directToolAnswer } from "./live/directAnswer";
import { liveAnswerSchema } from "./live/messageOffer";
import { withSafetyIdentifier, writtenReplyMaxOutputTokens } from "./model";
import { createAgentTools, teamLanguage, unansweredQuestionRecorder, type AgentToolContext } from "./tools";

/**
 * A live call's caller waits in silence for the answer, so a failed model
 * request gets one retry instead of the SDK's two. Written replies keep the
 * SDK's default.
 */
export const LIVE_AGENT_MAX_RETRIES = 1;

/**
 * Its result's output is a LIVE_ANSWER_SCHEMA object when built with
 * structuredLiveAnswers, and plain text otherwise. With structured answers,
 * the answer carries the question the business's information didn't answer,
 * and the call saves it with saveUnansweredQuestion.
 *
 * Typed as the SDK's Agent interface rather than the ToolLoopAgent class: the
 * class exposes its settings, whose callbacks tie it to the exact output type,
 * so an agent built with structured answers wouldn't fit a wider class type.
 */
export type ConversationAgent = Agent<never, ToolSet, Record<string, unknown>, OutputInterface> & { saveUnansweredQuestion?: (question: string) => void };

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
  // With structured answers, the question goes in the answer instead of a tool call.
  const savesInAnswer = Boolean(input.structuredLiveAnswers) && agentCapabilities(input.context.snapshot, input.context).tools.includes(SAVE_TOOL);
  const tools = createAgentTools(input.context, { savesInAnswer });
  if (savesInAnswer) delete tools[SAVE_TOOL];
  const written = isWrittenChannel(input.context.channel);
  // OpenAI can tell one business's requests from another's without learning which business sent them.
  const model = withSafetyIdentifier(input.model, input.context.snapshot.businessId);
  const agent: ConversationAgent = new ToolLoopAgent({
    // A written reply cut by the output cap keeps only its complete sentences.
    // A model given by name can't be wrapped; every caller passes a model object.
    model: written && typeof model !== "string" ? wrapLanguageModel({ model, middleware: completeSentencesMiddleware }) : model,
    instructions: [buildAgentInstructions(input.context.snapshot, input.context, { savesInAnswer }), input.extraInstructions].filter(Boolean).join("\n\n"),
    tools,
    stopWhen,
    ...(input.structuredLiveAnswers ? { output: Output.object({ name: "live_answer", schema: liveAnswerSchema(teamLanguage(input.context.snapshot)) }) } : {}),
    // A chat, a text or an Instagram message needs text to send, and a step
    // that ends on a tool call has none. So the last step can only save the
    // question or write, and the step after a save can only write.
    ...(written ? {} : { maxRetries: LIVE_AGENT_MAX_RETRIES }),
    ...(written ? { maxOutputTokens: writtenReplyMaxOutputTokens(), prepareStep: ({ steps, stepNumber }: { steps: ReadonlyArray<AgentStep>; stepNumber: number }) => lastStepTools(steps, stepNumber, SAVE_TOOL in tools) } : {}),
    ...(input.onAction ? { onStepEnd: ({ toolResults }: { toolResults: ReadonlyArray<{ toolName: string; output: unknown }> }) => { if (toolResults.some(changedSomething)) input.onAction?.(); } } : {}),
  });
  if (savesInAnswer) agent.saveUnansweredQuestion = unansweredQuestionRecorder(input.context);
  return agent;
}

const LOOKUP_STEPS = 4;
const SAVE_TOOL = "saveUnansweredQuestion";

type AgentStep = { text: string; toolCalls: ReadonlyArray<{ toolName: string }>; toolResults?: ReadonlyArray<{ toolName: string; output: unknown }> };

/** A step whose only tool calls save an unanswered question. */
function savedOnly(step: AgentStep | undefined): boolean {
  return Boolean(step?.toolCalls.length) && step!.toolCalls.every((call) => call.toolName === SAVE_TOOL);
}

/** The lookup steps, plus one for saving the question. */
function stepBudget(steps: ReadonlyArray<AgentStep>): number {
  return LOOKUP_STEPS + (steps.some(savedOnly) ? 1 : 0);
}

/**
 * The model saved the question and wrote its reply in the same step. A save
 * the tool refused, because no search ran first, lets the model search and
 * write the reply again.
 */
function repliedWhileSaving(step: AgentStep | undefined): boolean {
  return savedOnly(step) && step!.text.trim() !== "" && !(step!.toolResults ?? []).some((result) => (result.output as { ok?: unknown } | null)?.ok === false);
}

/** A step that searched the business's knowledge. */
function searched(step: AgentStep): boolean {
  return step.toolCalls.some((call) => call.toolName === "searchKnowledge");
}

/**
 * The tools a written reply's last step may still call: only the save, once,
 * and only after a search, since the tool refuses one without.
 */
function lastStepTools(steps: ReadonlyArray<AgentStep>, stepNumber: number, canSave: boolean): { toolChoice: "none" } | { activeTools: string[] } | undefined {
  if (stepNumber < stepBudget(steps) - 1) return undefined;
  return canSave && !steps.some(savedOnly) && steps.some(searched) ? { activeTools: [SAVE_TOOL] } : { toolChoice: "none" };
}

// A tool that answers { ok: false } refused before it changed anything.
function changedSomething(result: { toolName: string; output: unknown }): boolean {
  return toolUse(result.toolName).kind === "action" && (result.output as { ok?: unknown } | null)?.ok !== false;
}
