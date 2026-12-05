import { demoSnapshot } from "@lobbystack/shared";
import { generateText, streamText, wrapLanguageModel } from "ai";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createConversationAgent } from "./agent";
import { completeSentencesMiddleware, lastSentenceEnd } from "./completeSentences";

/** The text a reply cut by the output cap keeps. */
function kept(text: string): string {
  return text.slice(0, lastSentenceEnd(text, { final: true }));
}

describe("lastSentenceEnd", () => {
  it.each([
    ["English", "We're open until 5 on Saturday. If you want, I can book", "We're open until 5 on Saturday."],
    ["French", "Bien sûr ! Nous sommes ouverts jusqu'à 18 h. Si vous voulez,", "Bien sûr ! Nous sommes ouverts jusqu'à 18 h."],
    ["Italian", "Siamo aperti fino alle 18. Se vuole,", "Siamo aperti fino alle 18."],
    ["Spanish", "¿Quiere reservar? Tenemos un hueco el lunes a las", "¿Quiere reservar?"],
    ["Russian", "Мы работаем до шести. Если хотите, я могу", "Мы работаем до шести."],
    ["Japanese", "営業時間は午前9時から午後6時までです。ご予約は", "営業時間は午前9時から午後6時までです。"],
    ["Chinese", "我们周六营业。您想预约吗？我们可以", "我们周六营业。您想预约吗？"],
  ])("keeps the complete sentences of a cut %s reply", (_language, text, expected) => {
    expect(kept(text)).toBe(expected);
  });

  it("doesn't end a sentence inside a price or a web address", () => {
    expect(kept("A haircut is $25.25 and a color is $40.")).toBe("");
    expect(kept("Hi there. A haircut is $25.25 and a color is $")).toBe("Hi there.");
    expect(kept("Hi there. Book at example.com")).toBe("Hi there.");
  });

  it("never trusts a period at the very end of a cut reply, which may be half a price", () => {
    expect(kept("Hi there. A haircut is $25.")).toBe("Hi there.");
    expect(kept("Hi there. Can I help?")).toBe("Hi there. Can I help?");
    expect(kept("Hi there! Merci…")).toBe("Hi there! Merci…");
  });

  it("keeps closing quotes, brackets and emphasis with their sentence", () => {
    expect(kept('He said "we open at 9." Then')).toBe('He said "we open at 9."');
    expect(kept("(We close early on Fridays.) Then")).toBe("(We close early on Fridays.)");
    expect(kept("**We're closed Sunday!** Then")).toBe("**We're closed Sunday!**");
    expect(kept("「営業中です。」ご予約")).toBe("「営業中です。」");
  });

  it("keeps finished lines of a list, and drops a line that only leads into the next", () => {
    expect(kept("Our prices:\n- Haircut $25\n- Color $4")).toBe("Our prices:\n- Haircut $25");
    expect(kept("Our prices:\n- Haircut $")).toBe("");
    expect(kept("Hello.\n\n1. Haircut $25\n2. Color $40\n3.")).toBe("Hello.\n\n1. Haircut $25\n2. Color $40");
    expect(kept("Hello.\n\n1. Haircut")).toBe("Hello.");
  });

  it("waits for the next character before ending a sentence while the text still grows", () => {
    expect(lastSentenceEnd("We open at 9!", { final: false })).toBe(0);
    expect(lastSentenceEnd("We open at 9! S", { final: false })).toBe(13);
    expect(lastSentenceEnd("営業中です。", { final: false })).toBe(0);
  });

  it("scans on from an earlier end", () => {
    const text = "One. Two. Three";
    expect(lastSentenceEnd(text, { final: false, from: 4 })).toBe(9);
    expect(lastSentenceEnd(text, { final: false, from: 9 })).toBe(9);
  });

  it("returns where it started on long text with no end, in one pass", () => {
    const text = `${"a".repeat(200_000)}`;
    const started = performance.now();
    expect(lastSentenceEnd(text, { final: true })).toBe(0);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 4_000, text: 300, reasoning: 3_700 } };

/** A model that streams `deltas` and stops for `finishReason`. */
function streamingModel(deltas: string[], finishReason: "stop" | "length") {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "text_1" },
        ...deltas.map((delta) => ({ type: "text-delta" as const, id: "text_1", delta })),
        { type: "text-end", id: "text_1" },
        { type: "finish", finishReason: { unified: finishReason, raw: finishReason === "length" ? "max_output_tokens" : undefined }, usage },
      ]),
    }),
  });
}

function generatingModel(text: string, finishReason: "stop" | "length") {
  return new MockLanguageModelV4({
    doGenerate: async () => ({ content: [{ type: "text", text }], finishReason: { unified: finishReason, raw: undefined }, usage, warnings: [] }),
  });
}

const cutDeltas = ["Siamo aperti ", "fino alle 18", ". Il taglio costa $25", ".25. Se ", "vuole,"];

describe("completeSentencesMiddleware", () => {
  it("drops the unfinished sentence of a streamed reply the output cap cut, before anyone sees it", async () => {
    const result = streamText({ model: wrapLanguageModel({ model: streamingModel(cutDeltas, "length"), middleware: completeSentencesMiddleware }), prompt: "Orari?" });
    const seen: string[] = [];
    for await (const part of result.textStream) seen.push(part);
    expect(seen.join("")).toBe("Siamo aperti fino alle 18. Il taglio costa $25.25.");
    expect(await result.text).toBe("Siamo aperti fino alle 18. Il taglio costa $25.25.");
    expect(await result.finishReason).toBe("length");
  });

  it("lets out a reply a sentence at a time while it streams", async () => {
    const result = streamText({ model: wrapLanguageModel({ model: streamingModel(cutDeltas, "stop"), middleware: completeSentencesMiddleware }), prompt: "Orari?" });
    const seen: string[] = [];
    for await (const part of result.textStream) seen.push(part);
    expect(seen).toEqual(["Siamo aperti fino alle 18.", " Il taglio costa $25.25.", " Se vuole,"]);
    expect(await result.text).toBe("Siamo aperti fino alle 18. Il taglio costa $25.25. Se vuole,");
  });

  it("keeps the complete sentences of a cut reply that wasn't streamed", async () => {
    const model = wrapLanguageModel({ model: generatingModel("Мы работаем до шести. Если хотите, я могу", "length"), middleware: completeSentencesMiddleware });
    expect((await generateText({ model, prompt: "?" })).text).toBe("Мы работаем до шести.");
  });

  it("leaves a reply the model finished alone", async () => {
    const model = wrapLanguageModel({ model: generatingModel("We open at 9. See you", "stop"), middleware: completeSentencesMiddleware });
    expect((await generateText({ model, prompt: "?" })).text).toBe("We open at 9. See you");
  });

  it("leaves nothing of a cut reply with no complete sentence, so the caller can say it was cut", async () => {
    const result = streamText({ model: wrapLanguageModel({ model: streamingModel(["Il taglio costa $25", ".25 e se"], "length"), middleware: completeSentencesMiddleware }), prompt: "?" });
    expect(await result.text).toBe("");
    expect(await result.finishReason).toBe("length");
  });
});

describe("createConversationAgent", () => {
  const context = { domain: { db: {} as never }, snapshot: demoSnapshot };

  it("cuts a written reply back to its complete sentences when the output cap stops it", async () => {
    for (const channel of ["web_chat", "instagram", "sms"] as const) {
      const agent = createConversationAgent({ model: streamingModel(cutDeltas, "length"), context: { ...context, channel } });
      expect(await (await agent.stream({ prompt: "Orari?" })).text).toBe("Siamo aperti fino alle 18. Il taglio costa $25.25.");
      const generated = createConversationAgent({ model: generatingModel("Мы работаем до шести. Если хотите, я могу", "length"), context: { ...context, channel } });
      expect((await generated.generate({ prompt: "?" })).text).toBe("Мы работаем до шести.");
    }
  });

  it("leaves a call's answers as the model wrote them", async () => {
    const agent = createConversationAgent({ model: generatingModel("We open at 9. If you", "length"), context: { ...context, channel: "voice" } });
    expect((await agent.generate({ prompt: "?" })).text).toBe("We open at 9. If you");
  });
});
