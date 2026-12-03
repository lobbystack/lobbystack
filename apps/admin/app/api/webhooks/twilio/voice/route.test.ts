import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ valid: vi.fn(), execute: vi.fn(), fallback: vi.fn(), end: vi.fn() }));
vi.mock("@lobbystack/domain", () => ({ resolveRefusedCallForward: mocks.fallback, endRefusedCallForward: mocks.end }));
vi.mock("@lobbystack/providers/twilio/webhookSecurity", () => ({ resolveTwilioWebhookUrl: (url: string) => url, validateTwilioSignature: mocks.valid }));
vi.mock("@/lib/api-helpers", () => ({ getAppDatabase: () => ({ db: { execute: mocks.execute } }) }));
vi.mock("@/lib/domain-context", () => ({ createWorkerDomainContext: () => ({}) }));
import { POST } from "./route";

const NUMBER = "+15815550100";
const BUSINESS = "11111111-1111-4111-8111-111111111111";
const request = (fields: Record<string, string>, query = "") => new Request(`https://admin.example.invalid/api/webhooks/twilio/voice${query}`, { method: "POST", body: new URLSearchParams({ CallSid: "CAfixture", From: "+14165550134", ...fields }) });
const twiml = (verb: string) => `<?xml version="1.0" encoding="UTF-8"?><Response>${verb}</Response>`;
const forwardEnded = `https://admin.example.invalid/api/webhooks/twilio/voice?forwardEnded=${BUSINESS}`;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_BASE_URL", "https://admin.example.invalid");
  mocks.valid.mockReturnValue(true);
  mocks.execute.mockResolvedValue({ rows: [{ business_id: BUSINESS }] });
  mocks.end.mockResolvedValue(undefined);
});

it("forwards a call the agent refused at the plan's limit to where the business's fallback points, and asks Twilio to report when it ends", async () => {
  mocks.fallback.mockResolvedValue("+14165550111");
  const response = await POST(request({ To: NUMBER }));
  expect(await response.text()).toBe(twiml(`<Dial timeLimit="1800" action="${forwardEnded}" method="POST">+14165550111</Dial>`));
  // The call ID counts the forward toward the business's forwards at once.
  expect(mocks.fallback).toHaveBeenCalledWith({}, { businessId: BUSINESS, e164: NUMBER, provider: "twilio", providerCallId: "CAfixture" });
});

it("gives a busy signal instead of forwarding when the business is already on all its forwards at once", async () => {
  // resolveRefusedCallForward answers null past the limit.
  mocks.fallback.mockResolvedValue(null);
  expect(await (await POST(request({ To: NUMBER }))).text()).toBe(twiml('<Reject reason="busy"/>'));
  expect(mocks.fallback).toHaveBeenCalledWith({}, expect.objectContaining({ providerCallId: "CAfixture" }));
});

it("gives a busy signal to a call with no CallSid, whose forward couldn't be counted", async () => {
  mocks.fallback.mockResolvedValue("+14165550111");
  const body = new URLSearchParams({ From: "+14165550134", To: NUMBER });
  expect(await (await POST(new Request("https://admin.example.invalid/api/webhooks/twilio/voice", { method: "POST", body }))).text()).toBe(twiml('<Reject reason="busy"/>'));
  expect(mocks.fallback).not.toHaveBeenCalled();
});

it("frees the forward's slot when Twilio reports the forward over, and hangs up", async () => {
  const response = await POST(request({ To: NUMBER, DialCallStatus: "completed", DialCallDuration: "42" }, `?forwardEnded=${BUSINESS}`));
  expect(await response.text()).toBe(twiml("<Hangup/>"));
  expect(mocks.end).toHaveBeenCalledWith({}, { businessId: BUSINESS, providerCallId: "CAfixture" });
  expect(mocks.fallback).not.toHaveBeenCalled();
});

it("still hangs up when the forward's end can't be saved", async () => {
  mocks.end.mockRejectedValue(new Error("database down"));
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const response = await POST(request({ DialCallStatus: "no-answer" }, `?forwardEnded=${BUSINESS}`));
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(twiml("<Hangup/>"));
  error.mockRestore();
});

it("ignores a forward report that names no business", async () => {
  expect(await (await POST(request({}, "?forwardEnded=not-a-business"))).text()).toBe(twiml("<Hangup/>"));
  expect(mocks.end).not.toHaveBeenCalled();
});

it("refuses an unsigned forward report", async () => {
  mocks.valid.mockReturnValue(false);
  expect((await POST(request({}, `?forwardEnded=${BUSINESS}`))).status).toBe(401);
  expect(mocks.end).not.toHaveBeenCalled();
});

it("gives a busy signal when the business has nowhere to forward the call", async () => {
  mocks.fallback.mockResolvedValue(null);
  expect(await (await POST(request({ To: NUMBER }))).text()).toBe(twiml('<Reject reason="busy"/>'));
});

it("finds the dialled number in Called when a trunk failover addresses To to the SIP URI", async () => {
  mocks.fallback.mockResolvedValue("+14165550111");
  await POST(request({ To: "sip:proj_1@sip.api.openai.com", Called: NUMBER }));
  expect(mocks.fallback).toHaveBeenCalledWith({}, { businessId: BUSINESS, e164: NUMBER, provider: "twilio", providerCallId: "CAfixture" });
});

it("passes the line that forwarded the call here, which the forward must not ring", async () => {
  mocks.fallback.mockResolvedValue(null);
  expect(await (await POST(request({ To: NUMBER, ForwardedFrom: "+14165550111" }))).text()).toBe(twiml('<Reject reason="busy"/>'));
  expect(mocks.fallback).toHaveBeenCalledWith({}, { businessId: BUSINESS, e164: NUMBER, forwardedFrom: "+14165550111", provider: "twilio", providerCallId: "CAfixture" });
});

it("gives a busy signal to a number no business owns", async () => {
  mocks.execute.mockResolvedValue({ rows: [{ business_id: null }] });
  expect(await (await POST(request({ To: NUMBER }))).text()).toBe(twiml('<Reject reason="busy"/>'));
  expect(mocks.fallback).not.toHaveBeenCalled();
});

it("refuses a request without a valid Twilio signature", async () => {
  mocks.valid.mockReturnValue(false);
  expect((await POST(request({ To: NUMBER }))).status).toBe(401);
  expect(mocks.fallback).not.toHaveBeenCalled();
});
