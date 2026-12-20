import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ unwrap: vi.fn(), reject: vi.fn(), accept: vi.fn(), execute: vi.fn(), snapshot: vi.fn(), forAgent: vi.fn(), buildSession: vi.fn(), startLivePhoneCall: vi.fn(), finishLiveCall: vi.fn(), attach: vi.fn(), isNumberTrialEnded: vi.fn(), markNumberTrialMinutesExhausted: vi.fn(), recordAcceptedLivePhoneModel: vi.fn(), recordEvent: vi.fn(), getCallOrigin: vi.fn(), providerPhoneRows: vi.fn() }));

vi.mock("@lobbystack/agent-core/live/session", () => ({ buildPhoneSessionConfig: mocks.buildSession }));
// The real refusal error and its check, so the test meets the error startCall throws.
vi.mock("@lobbystack/domain", async () => ({ isConcurrentCallLimitError: (await vi.importActual<typeof import("../../../../../../../packages/domain/src/server/concurrentCalls")>("../../../../../../../packages/domain/src/server/concurrentCalls")).isConcurrentCallLimitError, finishLiveCall: mocks.finishLiveCall, getBusinessSnapshotForAgent: mocks.forAgent, getCachedBusinessSnapshot: mocks.snapshot, startLivePhoneCall: mocks.startLivePhoneCall, isNumberTrialEnded: mocks.isNumberTrialEnded, markNumberTrialMinutesExhausted: mocks.markNumberTrialMinutesExhausted, recordAcceptedLivePhoneModel: mocks.recordAcceptedLivePhoneModel, recordProductEventBestEffort: mocks.recordEvent }));
vi.mock("@/lib/api-helpers", () => ({ getAppDatabase: () => ({ db: { execute: mocks.execute } }) }));
// The routed number's Twilio SID, read in the business's transaction for the carrier check.
vi.mock("@lobbystack/db", async (original) => ({
  ...await original<typeof import("@lobbystack/db")>(),
  withBusinessTransaction: async (_db: unknown, _scope: unknown, callback: (tx: unknown) => unknown) => callback({ select: () => ({ from: () => ({ where: () => ({ limit: mocks.providerPhoneRows }) }) }) }),
}));
vi.mock("@lobbystack/providers/twilio/twilioProvider", () => ({ TwilioProvider: class { getCallOrigin = mocks.getCallOrigin; } }));
vi.mock("@/lib/domain-context", () => ({ createWorkerDomainContext: () => ({}) }));
vi.mock("@/lib/live-prototype", () => ({
  attachWorkerToLiveSession: mocks.attach,
  getLiveClient: () => ({ webhooks: { unwrap: mocks.unwrap }, live: { sessions: { reject: mocks.reject, accept: mocks.accept } } }),
}));

import { concurrentCallLimitError } from "../../../../../../../packages/domain/src/server/concurrentCalls";
import { POST } from "./route";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("LIVE_PROTOTYPE_ENABLED", "true");
  mocks.reject.mockResolvedValue(undefined);
  mocks.execute.mockResolvedValue({ rows: [{ business_id: null, position: 1 }] });
  mocks.isNumberTrialEnded.mockResolvedValue(false);
  mocks.markNumberTrialMinutesExhausted.mockResolvedValue(true);
  mocks.buildSession.mockReturnValue({ model: "gpt-live-1.1", type: "live" });
  mocks.recordAcceptedLivePhoneModel.mockResolvedValue(undefined);
  mocks.recordEvent.mockResolvedValue(undefined);
  mocks.forAgent.mockImplementation(async (_domain: unknown, input: { loaded: unknown }) => input.loaded);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("POST /api/webhooks/openai/live", () => {
  it("leaves a call to an unknown number for the other deployment, without logging the caller's number", async () => {
    const warn = vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.unwrap.mockResolvedValue({
      type: "live.transport.incoming",
      data: {
        session_id: "live_1",
        sip_headers: [
          { name: "To", value: "<sip:proj_1@sip.api.openai.com>" },
          { name: "Diversion", value: "<sip:+15815550100@example.com>" },
          { name: "From", value: "\"Sam Lee\" <sip:+14165550134@example.com>" },
        ],
      },
    });

    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(response.status).toBe(200);
    expect(mocks.reject).not.toHaveBeenCalled();
    expect(mocks.accept).not.toHaveBeenCalled();
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain("+15815550100");
    expect(logged).not.toContain("4165550134");
    expect(logged).not.toContain("Sam Lee");
  });

  describe("with two agents on one business", () => {
    const ring = (dialled: string) => {
      mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", created_at: Math.floor(Date.now() / 1000), data: { session_id: "live_1", sip_headers: [{ name: "Diversion", value: `<sip:${dialled}@example.com>` }, { name: "From", value: "<sip:+14165550134@example.com>" }] } });
      return POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));
    };
    const stored = { businessId: "biz_1", greeting: "Default" };

    beforeEach(() => {
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
      mocks.snapshot.mockResolvedValue(stored);
      mocks.attach.mockResolvedValue(undefined);
      mocks.accept.mockResolvedValue(undefined);
      mocks.forAgent.mockImplementation(async (_domain: unknown, input: { agentId?: string }) => ({ ...stored, greeting: `Hi from ${input.agentId}` }));
    });

    it.each(["agent_a", "agent_b"])("answers as %s, the agent startLivePhoneCall read from the number", async (agentId) => {
      mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", agentId, duplicate: false, blocked: false, maxDurationMs: 300_000 });
      await ring("+15815550100");
      expect(mocks.forAgent).toHaveBeenCalledWith(expect.anything(), { businessId: "biz_1", agentId, loaded: stored });
      expect(mocks.buildSession).toHaveBeenCalledWith({ ...stored, greeting: `Hi from ${agentId}` });
      expect(mocks.attach).toHaveBeenCalledWith(expect.objectContaining({ agentId, callId: "call_1" }));
    });

    it("loads the snapshot and the call together, and projects only after both finish", async () => {
      let finishCall = (_value: unknown) => undefined as unknown;
      mocks.startLivePhoneCall.mockReturnValue(new Promise((resolve) => { finishCall = resolve; }));
      const answered = ring("+15815550100");
      await vi.waitFor(() => expect(mocks.startLivePhoneCall).toHaveBeenCalled());
      expect(mocks.snapshot).toHaveBeenCalledOnce();
      expect(mocks.forAgent).not.toHaveBeenCalled();
      finishCall({ callId: "call_1", conversationId: "conv_1", agentId: "agent_b", duplicate: false, blocked: false });
      await answered;
      expect(mocks.snapshot).toHaveBeenCalledOnce();
      expect(mocks.forAgent).toHaveBeenCalledOnce();
    });

    it("doesn't project for a blocked caller, or build a snapshot for a business with none", async () => {
      mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", agentId: "agent_b", duplicate: false, blocked: true });
      mocks.finishLiveCall.mockResolvedValue(true);
      await ring("+15815550100");
      expect(mocks.forAgent).not.toHaveBeenCalled();

      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      mocks.snapshot.mockResolvedValue(null);
      mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", agentId: "agent_b", duplicate: false, blocked: false });
      await ring("+15815550100");
      expect(mocks.forAgent).not.toHaveBeenCalled();
      expect(mocks.reject).toHaveBeenCalledWith("live_1", { status_code: 503 });
    });

    it("resumes a retried delivery as the agent its call recorded", async () => {
      mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", agentId: "agent_b", duplicate: true, blocked: false, maxDurationMs: 500_000 });
      await ring("+15815550100");
      expect(mocks.recordAcceptedLivePhoneModel).toHaveBeenCalledWith(expect.anything(), { businessId: "biz_1", callId: "call_1", model: "gpt-live-1.1" });
      expect(mocks.recordAcceptedLivePhoneModel).toHaveBeenCalledBefore(mocks.attach);
      expect(mocks.attach).toHaveBeenCalledWith(expect.objectContaining({ agentId: "agent_b", resume: true }));
    });

    it("attaches with no agent when the call has none", async () => {
      mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: false, blocked: false });
      await ring("+15815550100");
      expect(mocks.attach.mock.calls[0]?.[0]).not.toHaveProperty("agentId");
    });
  });

  it("finishes answering a retried call without touching its record", async () => {
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1", greeting: "Hi" });
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: true, blocked: false, maxDurationMs: 500_000 });
    // The first delivery already accepted it, so accepting again fails.
    mocks.accept.mockRejectedValue(new Error("already accepted"));
    mocks.attach.mockResolvedValue(undefined);
    mocks.unwrap.mockResolvedValue({
      type: "live.transport.incoming",
      data: { session_id: "live_1", sip_headers: [{ name: "Diversion", value: "<sip:+15815550100@example.com>" }, { name: "From", value: "<sip:+14165550134@example.com>" }] },
    });

    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(response.status).toBe(200);
    // It keeps the limit the first delivery reserved, and the worker continues the saved transcript.
    expect(mocks.attach).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "live_1", callId: "call_1", channel: "voice", maxDurationMs: 500_000, resume: true }));
    expect(mocks.finishLiveCall).not.toHaveBeenCalled();
  });

  it("accepts a call, hands it to the worker, and logs how long each step took", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1", greeting: "Hi" });
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: false, blocked: false });
    mocks.accept.mockResolvedValue(undefined);
    mocks.attach.mockResolvedValue(undefined);
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", created_at: Math.floor(Date.now() / 1000), data: { session_id: "live_1", sip_headers: [{ name: "Diversion", value: "<sip:+15815550100@example.com>" }] } });

    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(response.status).toBe(200);
    expect(mocks.accept).toHaveBeenCalledWith("live_1", expect.anything());
    expect(mocks.attach).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "live_1", callId: "call_1", channel: "voice" }));
    // A first delivery's attach isn't a resume, so the worker reads nothing extra.
    expect(mocks.attach.mock.calls[0]![0]).not.toHaveProperty("resume");
    const logged = info.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>).find((line) => line.event === "live.incoming");
    expect(logged).toMatchObject({ sessionId: "live_1", eventAgeMs: expect.any(Number), lookupMs: expect.any(Number), recordMs: expect.any(Number), acceptMs: expect.any(Number), attachMs: expect.any(Number) });
  });

  it("routes a forwarded call by the first candidate number that belongs to a business", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    // The business's old line is the first Diversion and isn't one of our numbers.
    mocks.execute.mockResolvedValue({ rows: [{ business_id: null, position: 1 }, { business_id: null, position: 2 }, { business_id: "biz_1", position: 3 }, { business_id: "biz_2", position: 4 }] });
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1", greeting: "Hi" });
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: false, blocked: false, maxDurationMs: 1_800_000 });
    mocks.accept.mockResolvedValue(undefined);
    mocks.attach.mockResolvedValue(undefined);
    mocks.unwrap.mockResolvedValue({
      type: "live.transport.incoming",
      data: {
        session_id: "live_1",
        sip_headers: [
          { name: "To", value: "<sip:proj_1@sip.api.openai.com>" },
          { name: "P-Called-Party-ID", value: "<sip:+15815550122@example.com>" },
          { name: "Diversion", value: "<sip:+14185550199@carrier.example>;reason=unconditional" },
          { name: "Diversion", value: "<sip:+14185550111@carrier.example>;reason=unconditional, <sip:+15815550100@twilio.example>" },
          { name: "From", value: "<sip:+14165550134@example.com>" },
        ],
      },
    });

    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(response.status).toBe(200);
    // One lookup, with every Diversion entry in order, then To, then P-Called-Party-ID.
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(new PgDialect().sqlToQuery(mocks.execute.mock.calls[0]![0] as SQL).params).toEqual(["+14185550199", "+14185550111", "+15815550100", "+15815550122"]);
    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ businessId: "biz_1", to: "+15815550100", from: "+14165550134" }));
    expect(mocks.attach).toHaveBeenCalledWith(expect.objectContaining({ callerPhone: "+14165550134", maxDurationMs: 1_800_000 }));
    const logged = info.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>).find((line) => line.event === "live.incoming");
    expect(logged).toMatchObject({ routedBy: "Diversion" });
  });

  it("routes a call whose only dialled number is in History-Info, as a translated Telnyx number can arrive", async () => {
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1", greeting: "Hi" });
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: false, blocked: false, maxDurationMs: 1_800_000 });
    mocks.accept.mockResolvedValue(undefined);
    mocks.attach.mockResolvedValue(undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.unwrap.mockResolvedValue({
      type: "live.transport.incoming",
      data: {
        session_id: "live_1",
        sip_headers: [
          { name: "To", value: "<sip:proj_1@sip.api.openai.com>" },
          { name: "History-Info", value: "<sip:+15815550100@sip.telnyx.com>;index=1, <sip:proj_1@sip.api.openai.com>;index=1.1" },
          { name: "From", value: "<sip:+14165550134@sip.telnyx.com>" },
        ],
      },
    });

    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(response.status).toBe(200);
    expect(new PgDialect().sqlToQuery(mocks.execute.mock.calls[0]![0] as SQL).params).toEqual(["+15815550100"]);
    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ businessId: "biz_1", to: "+15815550100" }));
  });

  it("routes a voice webhook's <Sip> call by X-LobbyStack-Called", async () => {
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1", greeting: "Hi" });
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: false, blocked: false, maxDurationMs: 1_800_000 });
    mocks.accept.mockResolvedValue(undefined);
    mocks.attach.mockResolvedValue(undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.unwrap.mockResolvedValue({
      type: "live.transport.incoming",
      data: {
        session_id: "live_1",
        sip_headers: [
          { name: "To", value: "<sip:proj_1@sip.api.openai.com;transport=tls>;tag=abc" },
          { name: "X-LobbyStack-Called", value: "tel:+15815550100" },
          { name: "From", value: "<sip:+14165550134@sip.twilio.com>" },
        ],
      },
    });

    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(response.status).toBe(200);
    expect(new PgDialect().sqlToQuery(mocks.execute.mock.calls[0]![0] as SQL).params).toEqual(["+15815550100"]);
    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ businessId: "biz_1", from: "+14165550134", to: "+15815550100" }));
  });

  it("finds a Telnyx call's number by its SIP connection when no header carries the dialled number", async () => {
    // First the connection lookup, then the usual lookup by number.
    mocks.execute.mockResolvedValueOnce({ rows: [{ phone: "+19302131887" }] }).mockResolvedValueOnce({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1", greeting: "Hi" });
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: false, blocked: false, maxDurationMs: 1_800_000 });
    mocks.accept.mockResolvedValue(undefined);
    mocks.attach.mockResolvedValue(undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.unwrap.mockResolvedValue({
      type: "live.transport.incoming",
      data: {
        session_id: "live_1",
        sip_headers: [
          { name: "To", value: "<sip:proj_1@sip.api.openai.com:5061>;tag=abc" },
          { name: "From", value: "<sip:+14165550134@sip.telnyx.com>" },
          { name: "X-Telnyx-Connection-id", value: "3081653174382102176" },
        ],
      },
    });

    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(response.status).toBe(200);
    expect(new PgDialect().sqlToQuery(mocks.execute.mock.calls[0]![0] as SQL).params).toEqual(["3081653174382102176"]);
    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ businessId: "biz_1", to: "+19302131887", from: "+14165550134" }));
    const logged = info.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>).find((line) => line.event === "live.incoming");
    expect(logged).toMatchObject({ routedBy: "X-Telnyx-Connection-id" });
  });

  it("records a withheld caller ID without a number and without a limit on an unlimited plan", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1", greeting: "Hi" });
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: false, blocked: false, maxDurationMs: undefined });
    mocks.accept.mockResolvedValue(undefined);
    mocks.attach.mockResolvedValue(undefined);
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", data: { session_id: "live_1", sip_headers: [{ name: "Diversion", value: "<sip:+15815550100@example.com>" }, { name: "From", value: "\"Anonymous\" <sip:anonymous@anonymous.invalid>" }] } });

    await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ from: undefined }));
    const attached = mocks.attach.mock.calls[0]![0] as Record<string, unknown>;
    expect(attached).not.toHaveProperty("callerPhone");
    expect(attached).not.toHaveProperty("maxDurationMs");
  });

  it("rejects a call to a business with no published snapshot and closes its record", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.snapshot.mockResolvedValue(null);
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: false, blocked: false });
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", created_at: Math.floor(Date.now() / 1000), data: { session_id: "live_1", sip_headers: [{ name: "Diversion", value: "<sip:+15815550100@example.com>" }] } });

    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(response.status).toBe(200);
    expect(mocks.reject).toHaveBeenCalledWith("live_1", { status_code: 503 });
    expect(mocks.accept).not.toHaveBeenCalled();
    expect(mocks.finishLiveCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ callId: "call_1", end: "setup_failed" }));
  });

  it("lets a call to an ended trial's number go unanswered, without recording it", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.isNumberTrialEnded.mockResolvedValue(true);
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", created_at: Math.floor(Date.now() / 1000), data: { session_id: "live_1", sip_headers: [{ name: "Diversion", value: "<sip:+15815550100@example.com>" }] } });

    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(response.status).toBe(200);
    expect(mocks.reject).toHaveBeenCalledWith("live_1", { status_code: 486 });
    expect(mocks.startLivePhoneCall).not.toHaveBeenCalled();
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it("hands a call over its plan's limit to the trunk's forwarding fallback, without recording it", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1" });
    mocks.markNumberTrialMinutesExhausted.mockResolvedValue(false);
    mocks.startLivePhoneCall.mockRejectedValue(Object.assign(new Error("Out of minutes."), { code: "voice_limit_reached" }));
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", created_at: Math.floor(Date.now() / 1000), data: { session_id: "live_1", sip_headers: [{ name: "Diversion", value: "<sip:+15815550100@example.com>" }] } });

    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(response.status).toBe(200);
    // Twilio fails over on 503 but never on 486, which would leave the caller a busy signal.
    expect(mocks.reject).toHaveBeenCalledWith("live_1", { status_code: 503 });
    expect(mocks.accept).not.toHaveBeenCalled();
    expect(mocks.finishLiveCall).not.toHaveBeenCalled();
  });

  it("hands a call over the plan's calls at once to the same forwarding fallback, and leaves a trial number on the agent", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1" });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.startLivePhoneCall.mockRejectedValue(concurrentCallLimitError({ limit: 5, plan: "free_cloud" }));
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", created_at: Math.floor(Date.now() / 1000), data: { session_id: "live_1", sip_headers: [{ name: "Diversion", value: "<sip:+15815550100@example.com>" }] } });

    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(response.status).toBe(200);
    // 503, as when minutes run out, so Twilio fails over and Telnyx forwards.
    expect(mocks.reject).toHaveBeenCalledWith("live_1", { status_code: 503 });
    expect(mocks.accept).not.toHaveBeenCalled();
    expect(mocks.attach).not.toHaveBeenCalled();
    expect(mocks.finishLiveCall).not.toHaveBeenCalled();
    // The next call may fit, so the number keeps its agent.
    expect(mocks.markNumberTrialMinutesExhausted).not.toHaveBeenCalled();
    // An expected refusal, not a failed call: nothing logs it as an error.
    expect(errors).not.toHaveBeenCalledWith("[live] incoming call failed", expect.anything());
    expect(mocks.reject).toHaveBeenCalledTimes(1);
  });

  it("turns a trial out of minutes over to forwarding when its limit stops a call", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1" });
    mocks.startLivePhoneCall.mockRejectedValue(Object.assign(new Error("Out of minutes."), { code: "voice_limit_reached" }));
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", created_at: Math.floor(Date.now() / 1000), data: { session_id: "live_1", sip_headers: [{ name: "Diversion", value: "<sip:+15815550100@example.com>" }] } });

    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(response.status).toBe(200);
    expect(mocks.markNumberTrialMinutesExhausted).toHaveBeenCalledWith(expect.anything(), { businessId: "biz_1" });
    expect(mocks.reject).toHaveBeenCalledWith("live_1", { status_code: 503 });
  });

  it("leaves an already answered call alone when a retried delivery can't load the snapshot", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.snapshot.mockRejectedValue(new Error("cache unavailable"));
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: true, blocked: false });
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", created_at: Math.floor(Date.now() / 1000), data: { session_id: "live_1", sip_headers: [{ name: "Diversion", value: "<sip:+15815550100@example.com>" }] } });

    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(response.status).toBe(503);
    expect(mocks.reject).not.toHaveBeenCalled();
    expect(mocks.finishLiveCall).not.toHaveBeenCalled();
  });

  it("leaves the call alone when the number lookup fails", async () => {
    mocks.execute.mockRejectedValue(new Error("connection terminated"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", data: { session_id: "live_1", sip_headers: [{ name: "Diversion", value: "<sip:+15815550100@example.com>" }] } });
    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));
    expect(response.status).toBe(503);
    expect(mocks.reject).not.toHaveBeenCalled();
  });

  it("rejects a call with no dialled number", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", data: { session_id: "live_1", sip_headers: [{ name: "To", value: "<sip:proj_1@sip.api.openai.com>" }] } });
    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));
    expect(response.status).toBe(200);
    expect(mocks.reject).toHaveBeenCalledWith("live_1", { status_code: 404 });
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});

describe("SIP routing evidence", () => {
  const post = (sipHeaders: Array<{ name: string; value: string }>) => {
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", created_at: Math.floor(Date.now() / 1000), data: { session_id: "live_1", sip_headers: sipHeaders } });
    return POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));
  };
  const params = (query: unknown) => new PgDialect().sqlToQuery(query as SQL).params;
  /** Answers the connection lookup with `connection` and the business lookup with `businesses`, by position. */
  const database = (businesses: Array<string | null>, connection?: string | null | Error) => {
    mocks.execute.mockImplementation(async (query: unknown) => {
      if (new PgDialect().sqlToQuery(query as SQL).sql.includes("resolve_phone_by_carrier_connection")) {
        if (connection instanceof Error) throw connection;
        return { rows: [{ phone: connection ?? null }] };
      }
      return { rows: businesses.map((business_id, index) => ({ business_id, position: index + 1 })) };
    });
  };
  const evidence = () => {
    expect(mocks.recordEvent).toHaveBeenCalledOnce();
    const [, input] = mocks.recordEvent.mock.calls[0] as [unknown, { name: string; businessId: string; properties: Record<string, unknown> }];
    expect(input).toMatchObject({ name: "voice.sip_routing_resolved", businessId: expect.any(String) });
    return input.properties;
  };
  // No digit run that could be part of a number or an ID.
  const expectNoValues = (logged: unknown) => expect(JSON.stringify(logged)).not.toMatch(/\d{4}/);

  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1", greeting: "Hi" });
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: false, blocked: false });
    mocks.accept.mockResolvedValue(undefined);
    mocks.attach.mockResolvedValue(undefined);
  });

  it("records voice.sip_routing_resolved with the routing header, header names and number counts, never a value", async () => {
    database(["biz_1"]);
    await post([
      { name: "To", value: "<sip:proj_1@sip.api.openai.com>" },
      { name: "Diversion", value: "<sip:+15815550100@twilio.example>;reason=unconditional" },
      { name: "From", value: "<sip:+14165550134@example.com>" },
      { name: "X-Twilio-CallSid", value: "CA0123456789abcdef0123456789abcdef" },
      { name: "X-Carrier-Note", value: "+15815550100" },
    ]);

    const recorded = evidence();
    expect(recorded).toEqual({
      carrier: "twilio",
      routedBy: "diversion",
      headers: ["diversion", "from", "to", "x-twilio-callsid"],
      otherHeaderCount: 1,
      diversionNumbers: 1,
      toNumbers: 0,
      pCalledPartyIdNumbers: 0,
      historyInfoNumbers: 0,
      lobbystackCalledNumbers: 0,
      twilioCallSid: true,
      telnyxConnection: false,
      telnyxConnectionMatches: null,
      routedOutsideTo: true,
      noNumber: false,
    });
    expectNoValues(recorded);
  });

  it("routes by a Diversion listed ahead of the To number, as before, and records that To didn't pick it", async () => {
    database(["biz_2", "biz_1"]);
    await post([
      { name: "To", value: "<sip:+15815550100@sip.telnyx.com>" },
      { name: "Diversion", value: "<sip:+14185550199@example.com>" },
      { name: "From", value: "<sip:+14165550134@example.com>" },
    ]);

    expect(params(mocks.execute.mock.calls[0]![0])).toEqual(["+14185550199", "+15815550100"]);
    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ businessId: "biz_2", to: "+14185550199" }));
    expect(evidence()).toMatchObject({ carrier: "unknown", routedBy: "diversion", diversionNumbers: 1, toNumbers: 1, routedOutsideTo: true, twilioCallSid: false });
  });

  it("routes by a forged X-LobbyStack-Called when no other header names a number, as before, and records it came without Twilio's headers", async () => {
    database(["biz_1"]);
    await post([
      { name: "To", value: "<sip:proj_1@sip.api.openai.com>" },
      { name: "X-LobbyStack-Called", value: "tel:+15815550100" },
      { name: "From", value: "<sip:+14165550134@example.com>" },
    ]);

    expect(params(mocks.execute.mock.calls[0]![0])).toEqual(["+15815550100"]);
    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ businessId: "biz_1", to: "+15815550100" }));
    const recorded = evidence();
    expect(recorded).toMatchObject({ carrier: "unknown", routedBy: "x-lobbystack-called", lobbystackCalledNumbers: 1, toNumbers: 0, twilioCallSid: false, routedOutsideTo: true });
    expectNoValues(recorded);
  });

  it("routes a Telnyx call by To when its connection names another number, as before, and warns without values", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    database(["biz_1"], "+19302131887");
    await post([
      { name: "To", value: "<sip:+15815550100@sip.telnyx.com>" },
      { name: "From", value: "<sip:+14165550134@sip.telnyx.com>" },
      { name: "X-Telnyx-Connection-id", value: "3081653174382102176" },
    ]);

    // The business lookup is the same one, by To's number alone.
    expect(mocks.execute.mock.calls.map(([query]) => params(query))).toEqual([["+15815550100"], ["3081653174382102176"]]);
    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ businessId: "biz_1", to: "+15815550100" }));
    expect(mocks.accept).toHaveBeenCalledOnce();
    const recorded = evidence();
    expect(recorded).toMatchObject({ carrier: "telnyx", routedBy: "to", telnyxConnection: true, telnyxConnectionMatches: false, routedOutsideTo: false });
    expectNoValues(recorded);
    expect(warn).toHaveBeenCalledWith("[live] X-Telnyx-Connection-id doesn't name the routed number's connection");
    expectNoValues(warn.mock.calls);
  });

  it("records a Telnyx connection that names the routed number, and leaves the call alone when that check fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const headers = [{ name: "To", value: "<sip:+15815550100@sip.telnyx.com>" }, { name: "X-Telnyx-Connection-id", value: "3081653174382102176" }];
    database(["biz_1"], "+15815550100");
    await post(headers);
    expect(evidence()).toMatchObject({ telnyxConnectionMatches: true });

    mocks.recordEvent.mockClear();
    database(["biz_1"], new Error("connection terminated"));
    const response = await post(headers);
    expect(response.status).toBe(200);
    expect(mocks.accept).toHaveBeenCalledTimes(2);
    expect(evidence()).toMatchObject({ telnyxConnectionMatches: null });
    expect(warn).not.toHaveBeenCalled();
  });

  it("logs the evidence of a call nothing routes, since there is no business to record it against", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await post([{ name: "To", value: "<sip:proj_1@sip.api.openai.com>" }, { name: "From", value: "<sip:+14165550134@example.com>" }]);

    expect(mocks.recordEvent).not.toHaveBeenCalled();
    const logged = info.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>).find((line) => line.event === "live.sip_routing");
    expect(logged).toMatchObject({ routedBy: "none", noNumber: true, routedOutsideTo: null, headers: ["from", "to"] });
    expectNoValues(logged);
  });
});

describe("live.sip_auth, the carrier check that only logs", () => {
  const callSid = "CA0123456789abcdef0123456789abcdef";
  const post = (extra: Array<{ name: string; value: string }>) => {
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", created_at: Math.floor(Date.now() / 1000), data: { session_id: "live_1", sip_headers: [
      { name: "To", value: "<sip:proj_1@sip.api.openai.com>" },
      { name: "Diversion", value: "<sip:+15815550100@twilio.example>" },
      { name: "From", value: "\"Sam Lee\" <sip:+14165550134@example.com>" },
      ...extra,
    ] } });
    return POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));
  };
  let info: { mock: { calls: unknown[][] } };
  const sipAuthLine = async () => {
    let line: string | undefined;
    await vi.waitFor(() => {
      line = info.mock.calls.map(([value]) => String(value)).find((value) => value.includes("\"live.sip_auth\""));
      expect(line).toBeDefined();
    });
    return line!;
  };
  // Nothing the caller sent: not their number or name, the dialled number, or the CallSid header's value.
  const expectNoCallerValues = (line: string) => {
    for (const value of ["4165550134", "Sam Lee", "5815550100", callSid]) expect(line).not.toContain(value);
  };
  const origin = (overrides: Record<string, unknown> = {}) => ({ accountSid: "AC_ours", direction: "trunking-originating", trunkSid: "TK_ours", phoneNumberSid: "PN_routed", startedAt: new Date(Date.now() - 1_500), ...overrides });

  beforeEach(() => {
    info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("TWILIO_ACCOUNT_SID", "AC_ours");
    vi.stubEnv("TWILIO_AUTH_TOKEN", "token");
    vi.stubEnv("TWILIO_SIP_TRUNK_SID", "TK_ours");
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.providerPhoneRows.mockResolvedValue([{ providerPhoneId: "PN_routed" }]);
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1", greeting: "Hi" });
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: false, blocked: false });
    mocks.accept.mockResolvedValue(undefined);
    mocks.attach.mockResolvedValue(undefined);
  });
  afterEach(() => { vi.useRealTimers(); });

  it("logs a Twilio trunk call whose account, trunk and number all match", async () => {
    mocks.getCallOrigin.mockResolvedValue(origin());
    const response = await post([{ name: "X-Twilio-CallSid", value: callSid }]);

    expect(response.status).toBe(200);
    expect(mocks.getCallOrigin).toHaveBeenCalledWith({ providerCallId: callSid });
    const line = await sipAuthLine();
    expect(JSON.parse(line)).toEqual({
      event: "live.sip_auth",
      sessionId: "live_1",
      twilio: { callSid: true, result: "fetched", direction: "trunking-originating", accountMatches: true, trunkMatches: true, numberMatches: true, ageMs: expect.any(Number), verifyMs: expect.any(Number) },
      telnyx: { connection: false, matches: null },
    });
    expect((JSON.parse(line) as { twilio: { ageMs: number } }).twilio.ageMs).toBeGreaterThanOrEqual(1_500);
    expectNoCallerValues(line);
  });

  it("logs a mismatch and still answers the call exactly as before", async () => {
    mocks.getCallOrigin.mockResolvedValue(origin({ accountSid: "AC_other", direction: "inbound", trunkSid: null, phoneNumberSid: "PN_other" }));
    await post([{ name: "X-Twilio-CallSid", value: callSid }]);

    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ businessId: "biz_1", to: "+15815550100" }));
    expect(mocks.accept).toHaveBeenCalledOnce();
    expect(mocks.reject).not.toHaveBeenCalled();
    const line = await sipAuthLine();
    expect(JSON.parse(line)).toMatchObject({ twilio: { result: "fetched", direction: "inbound", accountMatches: false, trunkMatches: false, numberMatches: false } });
    expectNoCallerValues(line);
  });

  it("logs a call without X-Twilio-CallSid and never calls Twilio", async () => {
    await post([]);
    expect(mocks.accept).toHaveBeenCalledOnce();
    expect(JSON.parse(await sipAuthLine())).toMatchObject({ twilio: { callSid: false } });
    expect(mocks.getCallOrigin).not.toHaveBeenCalled();
  });

  it("never sends a CallSid that isn't shaped like one to Twilio", async () => {
    await post([{ name: "X-Twilio-CallSid", value: "../Accounts/AC1/Calls/+14165550134" }]);
    expect(mocks.getCallOrigin).not.toHaveBeenCalled();
    const line = await sipAuthLine();
    expect(JSON.parse(line)).toMatchObject({ twilio: { callSid: true, result: "malformed" } });
    expect(line).not.toContain("4165550134");
  });

  it("answers the call when the Twilio lookup fails, and logs the failure without Twilio's message", async () => {
    mocks.getCallOrigin.mockRejectedValue(new Error(`The requested resource /Calls/${callSid}.json was not found`));
    const response = await post([{ name: "X-Twilio-CallSid", value: callSid }]);

    expect(response.status).toBe(200);
    expect(mocks.accept).toHaveBeenCalledOnce();
    const line = await sipAuthLine();
    expect(JSON.parse(line)).toMatchObject({ twilio: { callSid: true, result: "error", verifyMs: expect.any(Number) } });
    expect(JSON.parse(line).twilio).not.toHaveProperty("numberMatches");
    expectNoCallerValues(line);
  });

  it("answers and attaches before a slow Twilio lookup returns, then logs a timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mocks.getCallOrigin.mockReturnValue(new Promise(() => undefined));
    const response = await post([{ name: "X-Twilio-CallSid", value: callSid }]);

    // The webhook finished, call accepted, while Twilio hasn't answered.
    expect(response.status).toBe(200);
    expect(mocks.accept).toHaveBeenCalledOnce();
    expect(mocks.attach).toHaveBeenCalledOnce();
    expect(info.mock.calls.some(([value]) => String(value).includes("\"live.sip_auth\""))).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    expect(JSON.parse(await sipAuthLine())).toMatchObject({ twilio: { callSid: true, result: "timeout", verifyMs: expect.any(Number) } });
  });

  it("logs an unknown number match, not a mismatch, when the number's row can't be read", async () => {
    mocks.getCallOrigin.mockResolvedValue(origin());
    mocks.providerPhoneRows.mockRejectedValue(new Error("connection terminated"));
    await post([{ name: "X-Twilio-CallSid", value: callSid }]);
    expect(JSON.parse(await sipAuthLine())).toMatchObject({ twilio: { result: "fetched", accountMatches: true, numberMatches: null } });
  });

  it("logs whether a Telnyx call's connection is the routed number's, and nothing else from it", async () => {
    // The business lookup by To, then the connection lookup for the evidence.
    mocks.execute.mockResolvedValueOnce({ rows: [{ business_id: "biz_1", position: 1 }] }).mockResolvedValueOnce({ rows: [{ phone: "+19302131887" }] });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", created_at: Math.floor(Date.now() / 1000), data: { session_id: "live_1", sip_headers: [
      { name: "To", value: "<sip:+15815550100@sip.telnyx.com>" },
      { name: "From", value: "<sip:+14165550134@sip.telnyx.com>" },
      { name: "X-Telnyx-Connection-id", value: "3081653174382102176" },
    ] } });
    await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));

    expect(mocks.accept).toHaveBeenCalledOnce();
    const line = await sipAuthLine();
    expect(JSON.parse(line)).toEqual({ event: "live.sip_auth", sessionId: "live_1", twilio: { callSid: false }, telnyx: { connection: true, matches: false } });
    expect(line).not.toMatch(/\d{4}/);
  });
});

describe("the trunk call's CallSid", () => {
  const callSid = "CA0123456789abcdef0123456789abcdef";
  const post = (extra: Array<{ name: string; value: string }>) => {
    mocks.unwrap.mockResolvedValue({ type: "live.transport.incoming", created_at: Math.floor(Date.now() / 1000), data: { session_id: "live_1", sip_headers: [
      { name: "To", value: "<sip:proj_1@sip.api.openai.com>" },
      { name: "Diversion", value: "<sip:+15815550100@twilio.example>" },
      { name: "From", value: "<sip:+14165550134@example.com>" },
      ...extra,
    ] } });
    return POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));
  };

  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("TWILIO_ACCOUNT_SID", "AC_ours");
    vi.stubEnv("TWILIO_AUTH_TOKEN", "token");
    mocks.getCallOrigin.mockResolvedValue({ accountSid: "AC_ours", direction: "trunking-originating", trunkSid: "TK_ours", phoneNumberSid: "PN_routed", startedAt: new Date() });
    mocks.providerPhoneRows.mockResolvedValue([{ providerPhoneId: "PN_routed" }]);
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1", greeting: "Hi" });
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: false, blocked: false });
    mocks.accept.mockResolvedValue(undefined);
    mocks.attach.mockResolvedValue(undefined);
  });

  it("is stored with the call, so a transfer's leg can be found later", async () => {
    await post([{ name: "x-twilio-callsid", value: ` ${callSid} ` }]);
    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ businessId: "biz_1", carrierCallId: callSid }));
    expect(mocks.accept).toHaveBeenCalledOnce();
  });

  it("is dropped when it isn't shaped like a CallSid, and the call is still answered", async () => {
    await post([{ name: "X-Twilio-CallSid", value: "../Accounts/AC1/Calls/CA1" }]);
    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ carrierCallId: undefined }));
    expect(mocks.accept).toHaveBeenCalledOnce();
  });

  it("is undefined on a call without the header", async () => {
    await post([]);
    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ carrierCallId: undefined }));
  });
  it("passes the INVITE's Call-ID, which a carrier's retry of a refused call repeats", async () => {
    await post([{ name: "Call-ID", value: " 3c26b5f2-1a@telnyx " }]);
    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ sipCallId: "3c26b5f2-1a@telnyx" }));
  });
});

describe("transfer loop recovery", () => {
  beforeEach(() => {
    mocks.execute.mockResolvedValue({ rows: [{ business_id: "biz_1", position: 1 }] });
    mocks.snapshot.mockResolvedValue({ businessId: "biz_1", greeting: "Hi" });
    mocks.accept.mockResolvedValue(undefined);
    mocks.attach.mockResolvedValue(undefined);
  });

  it("marks a SIP Diversion loop as transferReturned for the session, worker, and logs", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_1", conversationId: "conv_1", duplicate: false, blocked: false, transferReturned: true });
    mocks.unwrap.mockResolvedValue({
      type: "live.transport.incoming",
      created_at: Math.floor(Date.now() / 1000),
      data: {
        session_id: "live_loop",
        sip_headers: [
          { name: "Diversion", value: "<sip:+15815550100@twilio.example>" },
          { name: "Diversion", value: "<sip:+14185550199@carrier.example>" },
          { name: "Diversion", value: "<sip:+15815550100@twilio.example>" },
          { name: "From", value: "<sip:+14165550134@example.com>" },
        ],
      },
    });
    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));
    expect(response.status).toBe(200);
    expect(mocks.startLivePhoneCall).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ transferReturnedHint: true }));
    expect(mocks.buildSession).toHaveBeenCalledWith({ businessId: "biz_1", greeting: "Hi" }, { transferReturned: true });
    expect(mocks.attach).toHaveBeenCalledWith(expect.objectContaining({ transferReturned: true }));
    const logged = info.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>).find((line) => line.event === "live.incoming");
    expect(logged).toMatchObject({ transferReturned: true });
  });

  it("marks a call with a recent transfer from startLivePhoneCall as transferReturned even without a SIP loop", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    mocks.startLivePhoneCall.mockResolvedValue({ callId: "call_2", conversationId: "conv_2", duplicate: false, blocked: false, transferReturned: true });
    mocks.unwrap.mockResolvedValue({
      type: "live.transport.incoming",
      created_at: Math.floor(Date.now() / 1000),
      data: {
        session_id: "live_recent",
        sip_headers: [
          { name: "Diversion", value: "<sip:+15815550100@twilio.example>" },
          { name: "From", value: "<sip:+14165550134@example.com>" },
        ],
      },
    });
    const response = await POST(new Request("https://admin.lobbystack.test/api/webhooks/openai/live", { method: "POST", body: "{}" }));
    expect(response.status).toBe(200);
    expect(mocks.startLivePhoneCall.mock.calls[0]?.[1]).not.toHaveProperty("transferReturnedHint");
    expect(mocks.buildSession).toHaveBeenCalledWith({ businessId: "biz_1", greeting: "Hi" }, { transferReturned: true });
    expect(mocks.attach).toHaveBeenCalledWith(expect.objectContaining({ transferReturned: true }));
  });
});
