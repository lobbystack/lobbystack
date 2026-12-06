import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CALLER_CHECK_TIMEOUT_MS, callerIsDone, callerIsLeaving } from "./callerDone";

function model(text: string) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text }],
      finishReason: { unified: "stop", raw: undefined },
      usage: { inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } },
      warnings: [],
    }),
  });
}

describe("callerIsDone", () => {
  it("ends the call only on a done answer", async () => {
    await expect(callerIsDone(model("done"), "Caller: Bye!")).resolves.toBe(true);
    await expect(callerIsDone(model(" Done.\n"), "Caller: Bye!")).resolves.toBe(true);
    await expect(callerIsDone(model("continue"), "Caller: Oh wait, one more thing.")).resolves.toBe(false);
    await expect(callerIsDone(model("I think they're done"), "Caller: Bye!")).resolves.toBe(false);
  });

  it("sends the conversation with the instructions", async () => {
    const mock = model("done");
    await callerIsDone(mock, "Receptionist: Goodbye!\nCaller: Bye!");
    const prompt = JSON.stringify(mock.doGenerateCalls[0]!.prompt);
    expect(prompt).toContain("Judge the caller's latest words");
    expect(prompt).toContain("Receptionist: Goodbye!\\nCaller: Bye!");
  });
});

describe("callerIsLeaving", () => {
  it("ends the call only on a done answer", async () => {
    await expect(callerIsLeaving(model("done"), "Caller: Bye bye.")).resolves.toBe(true);
    await expect(callerIsLeaving(model("continue"), "Caller: Thanks.")).resolves.toBe(false);
  });

  it("treats thanks alone as the caller staying", async () => {
    const mock = model("continue");
    await callerIsLeaving(mock, "Caller: Thanks.");
    expect(JSON.stringify(mock.doGenerateCalls[0]!.prompt)).toContain("only say thanks or okay");
  });

  it("reads a caller's turn split by the agent's reply as one turn", async () => {
    const mock = model("done");
    await callerIsLeaving(mock, "Caller: Nope. That's it\nReceptionist: You're welcome\nCaller: . Thanks\nReceptionist: .");
    expect(JSON.stringify(mock.doGenerateCalls[0]!.prompt)).toContain("read those pieces together as one turn");
  });
});

describe.each([["callerIsDone", callerIsDone], ["callerIsLeaving", callerIsLeaving]] as const)("%s request settings", (_name, check) => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("doesn't retry a failed request, since the call goes on without the answer", async () => {
    const failing = new MockLanguageModelV4({ doGenerate: async () => { throw new APICallError({ message: "Overloaded", url: "https://api.openai.com/v1/responses", requestBodyValues: {}, statusCode: 503, isRetryable: true }); } });
    await expect(check(failing, "Caller: Bye!")).rejects.toThrow("Overloaded");
    expect(failing.doGenerateCalls).toHaveLength(1);
  });

  it("gives up after CALLER_CHECK_TIMEOUT_MS, alongside the call's own abort", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const call = new AbortController();
    const mock = model("done");
    await check(mock, "Caller: Bye!", call.signal);
    expect(timeout).toHaveBeenCalledWith(CALLER_CHECK_TIMEOUT_MS);
    call.abort();
    expect(mock.doGenerateCalls[0]!.abortSignal?.aborted).toBe(true);
  });
});
