import { demoSnapshot } from "@lobbystack/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  rateLimit: vi.fn(),
  allowance: vi.fn(),
  room: vi.fn(),
  snapshot: vi.fn(),
  startLiveWebCall: vi.fn(),
  finishLiveCall: vi.fn(),
  recordProspectDemoCallStarted: vi.fn(),
  recordProspectDemoCallError: vi.fn(),
  recordVoiceSnapshotLoaded: vi.fn(),
  attach: vi.fn(),
  create: vi.fn(),
  hangup: vi.fn(),
  openaiHangup: vi.fn(async () => undefined),
}));

vi.mock("@lobbystack/domain", async (original) => ({
  ...(await original<typeof import("@lobbystack/domain")>()),
  businessHasPhoneNumber: (snapshot: { contactChannels: { phoneNumber?: string } }) => Boolean(snapshot.contactChannels.phoneNumber),
  checkWebCallRoom: mocks.room,
  finishLiveCall: mocks.finishLiveCall,
  getBusinessSnapshotForAgent: mocks.snapshot,
  getWebVoiceBillingAllowance: mocks.allowance,
  recordProspectDemoCallError: mocks.recordProspectDemoCallError,
  recordProspectDemoCallStarted: mocks.recordProspectDemoCallStarted,
  recordVoiceSnapshotLoaded: mocks.recordVoiceSnapshotLoaded,
  startLiveWebCall: mocks.startLiveWebCall,
}));
vi.mock("@/lib/live-web-call", async (original) => ({ ...(await original<typeof import("@/lib/live-web-call")>()), resolveLiveWebCallAccess: mocks.access, liveSessionEndToken: (sessionId: string) => `token-for-${sessionId}` }));
vi.mock("@/lib/web-voice-policy", () => ({ enforceWebVoiceRateLimits: mocks.rateLimit }));
vi.mock("@/lib/domain-context", () => ({ createWorkerDomainContext: () => ({ db: {} }) }));
vi.mock("@/lib/live-prototype", () => ({
  requireLivePrototype: vi.fn(),
  attachWorkerToLiveSession: mocks.attach,
  endLiveBrowserSession: mocks.hangup,
  getLiveClient: () => ({ live: { create: mocks.create, sessions: { hangup: mocks.openaiHangup } } }),
}));
import { POST } from "./route";

const snapshot = { ...demoSnapshot, businessId: "biz_1", greeting: "Hi", contactChannels: { phoneNumber: "+15815020392" } };

function start(widgetId: string, extra: Record<string, string> = {}) {
  return POST(new Request("https://admin.lobbystack.test/api/voice/live/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sdp: "v=0\r\n", widgetId, ...extra }) }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rateLimit.mockResolvedValue({ allowed: true });
  mocks.allowance.mockResolvedValue({ allowed: true });
  mocks.room.mockResolvedValue(null);
  mocks.snapshot.mockResolvedValue(snapshot);
  mocks.create.mockResolvedValue({ session: { id: "live_1" }, transport: { sdp: "answer" } });
  mocks.startLiveWebCall.mockResolvedValue({ callId: "call_1", maxDurationMs: 120_000 });
  mocks.hangup.mockResolvedValue(undefined);
  mocks.finishLiveCall.mockResolvedValue(true);
  mocks.recordProspectDemoCallError.mockResolvedValue(undefined);
  mocks.recordProspectDemoCallStarted.mockResolvedValue(undefined);
  mocks.attach.mockResolvedValue(undefined);
});

describe("POST /api/voice/live/session", () => {
  it("records a prospect demo call as intake-only and unbilled", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://admin.lobbystack.test", widgetId: "lobbystack-prospect-demo", prospectDemoId: "demo_1", dashboardTestCall: false, billable: false });
    const response = await start("lobbystack-prospect-demo", { businessSlug: "acme", prospectDemoToken: "secret" });
    expect(response.status).toBe(201);
    expect(mocks.allowance).not.toHaveBeenCalled();
    expect(mocks.startLiveWebCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ sessionId: "live_1", billable: false, sessionPurpose: "prospect_demo", prospectDemoId: "demo_1" }));
    expect(mocks.recordProspectDemoCallStarted).toHaveBeenCalledWith(expect.anything(), { businessId: "biz_1", prospectDemoId: "demo_1", callId: "call_1", channel: "web_voice", provider: "openai_live" });
    expect(mocks.attach).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "live_1", callId: "call_1", channel: "web_voice", intakeOnly: true, maxDurationMs: 120_000 }));
  });

  it("counts a partner's demo call against its minutes, as any of the partner's businesses' calls count", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://bright.portal.lobbystack.test", widgetId: "lobbystack-prospect-demo", prospectDemoId: "demo_1", dashboardTestCall: false, billable: true });
    const response = await start("lobbystack-prospect-demo", { businessSlug: "acme", prospectDemoToken: "secret" });
    expect(response.status).toBe(201);
    expect(mocks.allowance).toHaveBeenCalledWith(expect.anything(), { businessId: "biz_1" });
    expect(mocks.startLiveWebCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ billable: true, sessionPurpose: "prospect_demo", prospectDemoId: "demo_1" }));
    // It stays a demo: intake only, with its demo telemetry.
    expect(mocks.attach).toHaveBeenCalledWith(expect.objectContaining({ intakeOnly: true }));
    expect(mocks.recordProspectDemoCallStarted).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ prospectDemoId: "demo_1" }));

    mocks.allowance.mockResolvedValue({ allowed: false, errorCode: "voice_limit_reached" });
    expect((await start("lobbystack-prospect-demo", { businessSlug: "acme", prospectDemoToken: "secret" })).status).toBe(402);
  });

  it("stops before creating a session when the plan is out of minutes", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://admin.lobbystack.test", widgetId: "lobbystack-dashboard-test-call", dashboardTestCall: true, billable: true });
    mocks.allowance.mockResolvedValue({ allowed: false, errorCode: "voice_limit_reached" });
    const response = await start("lobbystack-dashboard-test-call");
    expect(response.status).toBe(402);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("stops before creating a session when the plan's calls at once are all in use", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://client.example", widgetId: "lobbystack-widget", dashboardTestCall: false, billable: true });
    mocks.room.mockResolvedValue({ limit: 5, plan: "free_cloud" });
    const response = await start("lobbystack-widget");
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ code: "concurrent_call_limit_reached" });
    expect(mocks.room).toHaveBeenCalledWith(expect.anything(), { businessId: "biz_1", provider: "openai_live", notify: true });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("closes the session when another call took the last slot while it opened", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://admin.lobbystack.test", widgetId: "lobbystack-dashboard-test-call", dashboardTestCall: true, billable: true });
    mocks.startLiveWebCall.mockRejectedValue(Object.assign(new Error("concurrent_call_limit_reached"), { status: 429, code: "concurrent_call_limit_reached" }));
    const response = await start("lobbystack-dashboard-test-call");
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ code: "concurrent_call_limit_reached" });
    expect(mocks.hangup).toHaveBeenCalledWith("live_1");
    // The refused call left no record to finish.
    expect(mocks.finishLiveCall).not.toHaveBeenCalled();
  });

  it("doesn't limit the landing site's demo, which still counts its minutes", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://www.lobbystack.test", widgetId: "lobbystack-landing", dashboardTestCall: false, billable: true, publicDemo: true });
    expect((await start("lobbystack-landing")).status).toBe(201);
    expect(mocks.room).not.toHaveBeenCalled();
    expect(mocks.allowance).toHaveBeenCalled();
    expect(mocks.startLiveWebCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ billable: true, limitCallsAtOnce: false }));
  });

  it("tells the bell about a refused widget call but not about the operator's own test call", async () => {
    mocks.room.mockResolvedValue({ limit: 5, plan: "free_cloud" });
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://client.example", widgetId: "lobbystack-widget", dashboardTestCall: false, billable: true });
    expect((await start("lobbystack-widget")).status).toBe(429);
    expect(mocks.room).toHaveBeenLastCalledWith(expect.anything(), { businessId: "biz_1", provider: "openai_live", notify: true });
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://admin.lobbystack.test", widgetId: "lobbystack-dashboard-test-call", dashboardTestCall: true, billable: true });
    expect((await start("lobbystack-dashboard-test-call")).status).toBe(429);
    expect(mocks.room).toHaveBeenLastCalledWith(expect.anything(), { businessId: "biz_1", provider: "openai_live", notify: false });

    // The check at the call's record follows the same rule.
    mocks.room.mockResolvedValue(null);
    await start("lobbystack-dashboard-test-call");
    expect(mocks.startLiveWebCall).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ limitCallsAtOnce: true, notifyCallsAtLimit: false }));
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://client.example", widgetId: "lobbystack-widget", dashboardTestCall: false, billable: true });
    await start("lobbystack-widget");
    expect(mocks.startLiveWebCall).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ limitCallsAtOnce: true, notifyCallsAtLimit: true }));
  });

  it("doesn't limit calls that use no minutes", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://admin.lobbystack.test", widgetId: "lobbystack-prospect-demo", prospectDemoId: "demo_1", dashboardTestCall: false, billable: false });
    expect((await start("lobbystack-prospect-demo", { businessSlug: "acme", prospectDemoToken: "secret" })).status).toBe(201);
    expect(mocks.room).not.toHaveBeenCalled();
  });

  it("keeps rate-limited callers away from the database", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://client.example", widgetId: "lobbystack-widget", dashboardTestCall: false, billable: true });
    mocks.rateLimit.mockResolvedValue({ allowed: false, status: 429, code: "web_voice_rate_limited" });
    const response = await start("lobbystack-widget");
    expect(response.status).toBe(429);
    expect(mocks.allowance).not.toHaveBeenCalled();
    expect(mocks.room).not.toHaveBeenCalled();
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("closes the session and records OpenAI's setup charge when the worker can't take it", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://admin.lobbystack.test", widgetId: "lobbystack-prospect-demo", prospectDemoId: "demo_1", dashboardTestCall: false, billable: false });
    mocks.attach.mockRejectedValue(new Error("Worker attach failed with status 500."));
    const response = await start("lobbystack-prospect-demo", { businessSlug: "acme", prospectDemoToken: "secret" });
    expect(response.status).toBe(500);
    expect(mocks.hangup).toHaveBeenCalledWith("live_1");
    expect(mocks.openaiHangup).not.toHaveBeenCalled();
    // OpenAI bills 15 seconds for creating the WebRTC session; the caller heard nothing.
    expect(mocks.finishLiveCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ callId: "call_1", seconds: 15, measuredSeconds: 0, end: "setup_failed", channel: "web_voice" }));
    expect(mocks.recordProspectDemoCallError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ prospectDemoId: "demo_1", callId: "call_1", reason: "web_call_start_failed" }));
  });

  it("falls back to OpenAI's hangup when the worker can't close the session either", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://admin.lobbystack.test", widgetId: "lobbystack-prospect-demo", prospectDemoId: "demo_1", dashboardTestCall: false, billable: false });
    mocks.attach.mockRejectedValue(new Error("Worker attach failed with status 500."));
    mocks.hangup.mockRejectedValue(new Error("Worker end failed with status 500."));
    const response = await start("lobbystack-prospect-demo", { businessSlug: "acme", prospectDemoToken: "secret" });
    expect(response.status).toBe(500);
    expect(mocks.openaiHangup).toHaveBeenCalledWith("live_1");
  });

  it("refuses the call when the business has no snapshot and none can be built", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://admin.lobbystack.test", widgetId: "lobbystack-dashboard-test-call", dashboardTestCall: true, billable: true });
    mocks.snapshot.mockResolvedValue(null);
    expect((await start("lobbystack-dashboard-test-call")).status).toBe(409);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("starts a test call as the agent the operator chose, and records it", async () => {
    const agentId = "6b0c1f8e-3f5a-4d57-9f7c-1b2f7c3f2a11";
    mocks.access.mockResolvedValue({ businessId: "biz_1", agentId, origin: "https://admin.lobbystack.test", widgetId: "lobbystack-dashboard-test-call", dashboardTestCall: true, billable: true });
    mocks.startLiveWebCall.mockResolvedValue({ callId: "call_1", agentId, maxDurationMs: 120_000 });
    expect((await start("lobbystack-dashboard-test-call", { agentId })).status).toBe(201);
    expect(mocks.access).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ agentId }));
    expect(mocks.snapshot).toHaveBeenCalledWith(expect.anything(), { businessId: "biz_1", agentId });
    expect(mocks.startLiveWebCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ agentId }));
    expect(mocks.attach).toHaveBeenCalledWith(expect.objectContaining({ agentId }));
  });

  it("starts a test call with no agent as the default agent", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://admin.lobbystack.test", widgetId: "lobbystack-dashboard-test-call", dashboardTestCall: true, billable: true });
    expect((await start("lobbystack-dashboard-test-call")).status).toBe(201);
    expect(mocks.snapshot).toHaveBeenCalledWith(expect.anything(), { businessId: "biz_1", agentId: undefined });
    expect(mocks.startLiveWebCall.mock.calls[0]?.[1]).not.toHaveProperty("agentId");
  });

  it("refuses an agent id that isn't one, before it reaches the database", async () => {
    expect((await start("lobbystack-dashboard-test-call", { agentId: "not-a-uuid" })).status).toBe(400);
    expect(mocks.access).not.toHaveBeenCalled();
  });

  it("stops a test call on an agent the operator can't reach", async () => {
    mocks.access.mockResolvedValue({ status: 404, code: "agent_not_found" });
    const response = await start("lobbystack-dashboard-test-call", { agentId: "6b0c1f8e-3f5a-4d57-9f7c-1b2f7c3f2a11" });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "agent_not_found" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("starts widget voice as the key's agent", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", agentId: "agent-after-hours", origin: "https://client.example", widgetId: "lobbystack-widget", dashboardTestCall: false, billable: true });
    expect((await start("lobbystack-widget")).status).toBe(201);
    expect(mocks.snapshot).toHaveBeenCalledWith(expect.anything(), { businessId: "biz_1", agentId: "agent-after-hours" });
    expect(mocks.startLiveWebCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ agentId: "agent-after-hours" }));
  });

  it("refuses widget voice for a business without a phone number", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://client.example", widgetId: "lobbystack-widget", dashboardTestCall: false, billable: true });
    mocks.snapshot.mockResolvedValue({ ...snapshot, contactChannels: {} });
    const response = await start("lobbystack-widget");
    expect(response.status).toBe(403);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("passes the WebRTC offer to OpenAI unchanged and requests GPT-Live 1.1", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://admin.lobbystack.test", widgetId: "lobbystack-dashboard-test-call", dashboardTestCall: true, billable: true });
    await start("lobbystack-dashboard-test-call");
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ model: "gpt-live-1.1" }),
      transport: { type: "webrtc", sdp: "v=0\r\n" },
    }));
  });

  it("returns the end token only the starting browser gets", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://admin.lobbystack.test", widgetId: "lobbystack-dashboard-test-call", dashboardTestCall: true, billable: true });
    const response = await start("lobbystack-dashboard-test-call");
    await expect(response.json()).resolves.toMatchObject({ sessionId: "live_1", endToken: "token-for-live_1", sdp: "answer" });
  });

  it("tells the browser whether the agent opens the call", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://admin.lobbystack.test", widgetId: "lobbystack-dashboard-test-call", dashboardTestCall: true, billable: true });
    await expect((await start("lobbystack-dashboard-test-call")).json()).resolves.toMatchObject({ agentGreets: true });
    mocks.snapshot.mockResolvedValue({ ...snapshot, greeting: " " });
    await expect((await start("lobbystack-dashboard-test-call")).json()).resolves.toMatchObject({ agentGreets: false });
  });

  it("starts the landing demo in the language the visitor picked, and tells the worker", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://www.lobbystack.test", widgetId: "lobbystack-landing", billable: false });
    await start("lobbystack-landing", { language: "fr" });
    expect(mocks.attach).toHaveBeenCalledWith(expect.objectContaining({ language: "fr" }));
  });

  it("ignores a language from anyone but the landing demo, or one that isn't offered", async () => {
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://admin.lobbystack.test", widgetId: "lobbystack-dashboard-test-call", dashboardTestCall: true, billable: true });
    await start("lobbystack-dashboard-test-call", { language: "fr" });
    mocks.access.mockResolvedValue({ businessId: "biz_1", origin: "https://www.lobbystack.test", widgetId: "lobbystack-landing", billable: false });
    await start("lobbystack-landing", { language: "tlh" });
    for (const [input] of mocks.attach.mock.calls) expect(input).not.toHaveProperty("language");
    expect(mocks.attach).toHaveBeenCalledTimes(2);
  });

  it("rejects unknown callers", async () => {
    const response = await start("somebody-else");
    expect(response.status).toBe(400);
    expect(mocks.access).not.toHaveBeenCalled();
  });
});
