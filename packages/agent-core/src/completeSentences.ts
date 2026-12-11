import type { LanguageModelMiddleware } from "ai";

// A written reply cut by the output cap ends mid-sentence, or halfway
// through a price. This middleware lets a written reply out a sentence at a
// time, and drops the unfinished one when the model stops on the cap. Each
// step's text is handled on its own, as the model wrote it.

const SENTENCE_ENDS = new Set([".", "!", "?", "…"]);
// These end a sentence without a space after them.
const CJK_SENTENCE_ENDS = new Set(["。", "！", "？", "｡"]);
// Marks that close a sentence after its end: quotes, brackets, markdown emphasis.
const CLOSERS = new Set(['"', "'", "”", "’", "»", ")", "]", "*", "_", "」", "』", "）", "】"]);
// A line ending in these leads into the next one, so the line alone isn't complete.
const LEAD_INS = new Set([":", ",", ";"]);

function isSpace(char: string | undefined): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r" || char === " " || char === "　";
}

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= "0" && char <= "9";
}

/** Whether the "." at `dot` follows a number that opens its line, as in "2. Color". */
function numbersAListItem(text: string, dot: number): boolean {
  let start = dot;
  while (start > 0 && isDigit(text[start - 1])) start -= 1;
  if (start === dot) return false;
  let before = start - 1;
  while (before >= 0 && (text[before] === " " || text[before] === "\t")) before -= 1;
  return before < 0 || text[before] === "\n";
}

/**
 * Where the last complete sentence in `text` ends, scanning from `from`, an
 * earlier end. Returns `from` when nothing after it is complete.
 *
 * A sentence ends at ".", "!", "?" or "…" followed by a space, or at a CJK
 * end such as "。". A line break ends a line that has text and doesn't lead
 * into the next with ":", "," or ";". A "." between digits, as in "$25.25",
 * or after a list number, as in "2. Color", ends nothing.
 *
 * `final` says the text gets no more characters, so a "!", "?", "…" or CJK
 * end at the very end counts. A "." at the very end never does: it may be the
 * start of "$25.25" or "example.com".
 *
 * One pass over the text, with no regular expression.
 */
export function lastSentenceEnd(text: string, options: { final: boolean; from?: number }): number {
  const from = options.from ?? 0;
  let complete = from;
  // The end of the last non-space character since `complete`, or -1 when there is none.
  let contentEnd = -1;
  let index = from;
  while (index < text.length) {
    const char = text[index]!;
    if (char === "\n") {
      if (contentEnd > complete && !LEAD_INS.has(text[contentEnd - 1]!)) complete = contentEnd;
      index += 1;
      continue;
    }
    const cjk = CJK_SENTENCE_ENDS.has(char);
    if (!cjk && !SENTENCE_ENDS.has(char)) {
      if (!isSpace(char)) contentEnd = index + 1;
      index += 1;
      continue;
    }
    // A run of ends and closing marks: "?!", "...", ".)", '."' or "。」".
    let end = index + 1;
    let lastMark = char;
    while (end < text.length) {
      const next = text[end]!;
      if (SENTENCE_ENDS.has(next) || CJK_SENTENCE_ENDS.has(next)) lastMark = next;
      else if (!CLOSERS.has(next)) break;
      end += 1;
    }
    contentEnd = end;
    const lastIsCjk = CJK_SENTENCE_ENDS.has(lastMark);
    const listNumber = char === "." && numbersAListItem(text, index);
    let ends: boolean;
    if (listNumber) ends = false;
    else if (end === text.length) ends = options.final && lastMark !== ".";
    else ends = lastIsCjk || isSpace(text[end]);
    if (ends) complete = end;
    index = end;
  }
  return complete;
}

type WrapStream = NonNullable<LanguageModelMiddleware["wrapStream"]>;
type StreamResult = Awaited<ReturnType<Parameters<WrapStream>[0]["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;
type WrapGenerate = NonNullable<LanguageModelMiddleware["wrapGenerate"]>;
type GenerateResult = Awaited<ReturnType<Parameters<WrapGenerate>[0]["doGenerate"]>>;
type ProviderMetadata = Extract<StreamPart, { type: "text-delta" }>["providerMetadata"];

type TextState = { text: string; sent: number; providerMetadata: ProviderMetadata; end?: Extract<StreamPart, { type: "text-end" }>; released?: boolean };

// The finishes that may leave the last sentence unfinished: the output cap,
// and a provider stream that stopped without saying it was done.
const CUT_FINISHES = new Set<string>(["length", "interrupted"]);

// Parts that show the model moved past the text before them.
const LATER_CONTENT = new Set<string>(["text-start", "tool-input-start", "tool-call"]);

/**
 * Whether `delta`, added after `before`, can end a sentence. A sentence ends
 * only at an end mark, a line break, or the character after a mark or a
 * closing quote, so other deltas need no new scan. Without this check a long
 * run with no sentence end gets rescanned on every delta.
 */
function mayEndSentence(before: string, delta: string): boolean {
  const last = before[before.length - 1];
  if (last !== undefined && (SENTENCE_ENDS.has(last) || CJK_SENTENCE_ENDS.has(last) || CLOSERS.has(last))) return true;
  for (const char of delta) {
    if (char === "\n" || SENTENCE_ENDS.has(char) || CJK_SENTENCE_ENDS.has(char)) return true;
  }
  return false;
}

/**
 * Lets each text part out up to its last complete sentence, and holds its
 * end until the step finishes. A step that stopped on the output cap loses
 * its unfinished sentence; any other step lets the rest out. A text part
 * followed by another text part or a tool call is complete, so it goes out in
 * full first, and the parts keep the order the model wrote them in.
 */
function holdUnfinishedSentences(): TransformStream<StreamPart, StreamPart> {
  const texts = new Map<string, TextState>();
  const delta = (id: string, state: TextState, text: string): StreamPart => ({ type: "text-delta", id, delta: text, ...(state.providerMetadata ? { providerMetadata: state.providerMetadata } : {}) });
  const releaseInFull = (controller: TransformStreamDefaultController<StreamPart>) => {
    for (const [id, state] of texts) {
      if (state.text.length > state.sent) controller.enqueue(delta(id, state, state.text.slice(state.sent)));
      state.sent = state.text.length;
      state.released = true;
      if (state.end) {
        controller.enqueue(state.end);
        texts.delete(id);
      }
    }
  };
  const release = (controller: TransformStreamDefaultController<StreamPart>, cut: boolean) => {
    for (const [id, state] of texts) {
      const end = cut ? lastSentenceEnd(state.text, { final: true, from: state.sent }) : state.text.length;
      if (end > state.sent) controller.enqueue(delta(id, state, state.text.slice(state.sent, end)));
      if (state.end) controller.enqueue(state.end);
    }
    texts.clear();
  };
  return new TransformStream({
    transform(part, controller) {
      if (LATER_CONTENT.has(part.type)) releaseInFull(controller);
      if (part.type === "text-start") {
        texts.set(part.id, { text: "", sent: 0, providerMetadata: undefined });
        controller.enqueue(part);
        return;
      }
      const state = "id" in part ? texts.get(part.id) : undefined;
      if (part.type === "text-delta" && state) {
        if (state.released) {
          controller.enqueue(part);
          return;
        }
        const before = state.text;
        state.text += part.delta;
        if (part.providerMetadata) state.providerMetadata = part.providerMetadata;
        if (!mayEndSentence(before, part.delta)) return;
        const end = lastSentenceEnd(state.text, { final: false, from: state.sent });
        if (end > state.sent) {
          controller.enqueue(delta(part.id, state, state.text.slice(state.sent, end)));
          state.sent = end;
        }
        return;
      }
      if (part.type === "text-end" && state) {
        if (state.released) {
          controller.enqueue(part);
          texts.delete(part.id);
          return;
        }
        state.end = part;
        return;
      }
      if (part.type === "finish") release(controller, CUT_FINISHES.has(part.finishReason.unified));
      controller.enqueue(part);
    },
    // A stream that ends without finishing didn't say why; keep only complete sentences.
    flush(controller) {
      release(controller, true);
    },
  });
}

function trimCutText(content: GenerateResult["content"]): GenerateResult["content"] {
  let last = -1;
  content.forEach((part, index) => { if (part.type === "text") last = index; });
  return content.map((part, index) => index === last && part.type === "text" ? { ...part, text: part.text.slice(0, lastSentenceEnd(part.text, { final: true })) } : part);
}

/** Keeps a written reply cut by the output cap, or by a stream that stopped early, to its complete sentences, streamed or not. */
export const completeSentencesMiddleware: LanguageModelMiddleware = {
  wrapGenerate: async ({ doGenerate }) => {
    const result = await doGenerate();
    return CUT_FINISHES.has(result.finishReason.unified) ? { ...result, content: trimCutText(result.content) } : result;
  },
  wrapStream: async ({ doStream }) => {
    const { stream, ...rest } = await doStream();
    return { ...rest, stream: stream.pipeThrough(holdUnfinishedSentences()) };
  },
};
