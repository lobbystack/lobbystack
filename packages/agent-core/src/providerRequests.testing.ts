import { vi } from "vitest";

/**
 * Stubs fetch so models from createAgentModel answer "done" without the
 * network, and returns the JSON body of each request they sent. OpenAI's
 * Responses API and chat completions each get a reply in their own shape.
 */
export function captureProviderRequests(): Array<{ url: string; body: Record<string, unknown> }> {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url instanceof Request ? url.url : url);
    requests.push({ url: href, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    const reply = href.endsWith("/responses")
      ? { id: "resp_1", object: "response", created_at: 1, model: "gpt-6-luna", status: "completed", incomplete_details: null, output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] }], usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } }
      : { id: "chat_1", object: "chat.completion", created: 1, model: "local-model", choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }));
  return requests;
}
