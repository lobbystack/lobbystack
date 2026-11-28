import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { BusinessProfileWriter } from "@lobbystack/agent-core";
import type { JobEnvelope } from "@lobbystack/contracts";
import { finishBusinessProfileRegenerate, loadBusinessProfileInput, recordAiGenerationEvent, recordBusinessProfileGenerated, resetGeneratedBusinessProfile, saveGeneratedBusinessProfile, type BusinessProfileInput } from "@lobbystack/domain";

vi.mock("@lobbystack/domain", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lobbystack/domain")>();
  return {
    ...actual,
    finishBusinessProfileRegenerate: vi.fn(async () => undefined),
    loadBusinessProfileInput: vi.fn(),
    saveGeneratedBusinessProfile: vi.fn(async () => true),
    resetGeneratedBusinessProfile: vi.fn(async () => true),
    recordAiGenerationEvent: vi.fn(async () => "event"),
    recordBusinessProfileGenerated: vi.fn(async () => undefined),
  };
});

import { handleJob } from "./handlers";

afterEach(() => { vi.clearAllMocks(); });

const domain = { db: undefined as never };
const usage = { provider: "openai", model: "gpt-6-luna", latencyMs: 1_200, inputTokens: 2_400, outputTokens: 90, totalTokens: 2_490 };
const PROFILE = "Maple Family Clinic is a family practice in Toronto.\nA checkup costs $80.";

function job(businessId: string, payload: Record<string, unknown> = {}): JobEnvelope {
  return { jobId: randomUUID(), type: "business.generateSummary", queue: "bulk", businessId, payload: { businessId, ...payload }, trace: {}, idempotencyKey: `business-summary:${businessId}`, scheduled: false };
}

function profileInput(overrides: Partial<BusinessProfileInput> = {}): BusinessProfileInput {
  return { businessName: "Maple Family Clinic", locale: "en", profileSource: "placeholder", fingerprint: "new", currentFingerprint: null, sources: [{ title: "Pricing", text: "A checkup costs $80." }, { title: "Home", text: "Family practice in Toronto." }], ...overrides };
}

function writer(profile: string | null): BusinessProfileWriter {
  return { modelId: { provider: "openai", model: "gpt-6-luna" }, write: vi.fn(async () => ({ profile, usage })) };
}

describe("business.generateSummary writes the business profile", () => {
  it("writes the profile from the knowledge sources, saves it, and records the generation and the profile event", async () => {
    const businessId = randomUUID();
    vi.mocked(loadBusinessProfileInput).mockResolvedValueOnce(profileInput());
    const businessProfileWriter = writer(PROFILE);

    await expect(handleJob(job(businessId), { domain, businessProfileWriter })).resolves.toEqual({ status: "completed", entityId: businessId });
    expect(businessProfileWriter.write).toHaveBeenCalledWith({ businessName: "Maple Family Clinic", locale: "en", sources: profileInput().sources });
    expect(saveGeneratedBusinessProfile).toHaveBeenCalledWith(domain, { businessId, profile: PROFILE, fingerprint: "new" });
    expect(recordAiGenerationEvent).toHaveBeenCalledWith(domain, expect.objectContaining({ businessId, operation: "business.profile", inputTokens: 2_400 }));
    expect(recordBusinessProfileGenerated).toHaveBeenCalledWith(domain, { businessId, profile: PROFILE, sourceCount: 2 });
  });

  // A knowledge change queues this job; a later one on the same knowledge does nothing.
  it("writes it again after a knowledge change, and not when nothing changed", async () => {
    vi.mocked(loadBusinessProfileInput).mockResolvedValueOnce(profileInput({ profileSource: "generated", fingerprint: "after-change", currentFingerprint: "before-change" }));
    const businessProfileWriter = writer(PROFILE);
    await expect(handleJob(job(randomUUID(), { reason: "snippet_created" }), { domain, businessProfileWriter })).resolves.toMatchObject({ status: "completed" });
    expect(businessProfileWriter.write).toHaveBeenCalledTimes(1);

    vi.mocked(loadBusinessProfileInput).mockResolvedValueOnce(profileInput({ profileSource: "generated", fingerprint: "same", currentFingerprint: "same" }));
    await expect(handleJob(job(randomUUID(), { reason: "snippet_created" }), { domain, businessProfileWriter })).resolves.toMatchObject({ status: "skipped" });
    expect(businessProfileWriter.write).toHaveBeenCalledTimes(1);
  });

  // Migration 0220 made every summary a person wrote a text entry, so none blocks the profile.
  it("writes over a summary the previous release saved as a person's", async () => {
    vi.mocked(loadBusinessProfileInput).mockResolvedValueOnce(profileInput({ profileSource: "operator" }));
    const businessProfileWriter = writer(PROFILE);
    await expect(handleJob(job(randomUUID()), { domain, businessProfileWriter })).resolves.toMatchObject({ status: "completed" });
    expect(saveGeneratedBusinessProfile).toHaveBeenCalled();
  });

  it("skips the model when the business has no knowledge yet", async () => {
    vi.mocked(loadBusinessProfileInput).mockResolvedValueOnce(profileInput({ sources: [] }));
    const businessProfileWriter = writer("unused");
    await expect(handleJob(job(randomUUID()), { domain, businessProfileWriter })).resolves.toMatchObject({ status: "skipped" });
    expect(businessProfileWriter.write).not.toHaveBeenCalled();
    expect(saveGeneratedBusinessProfile).not.toHaveBeenCalled();
  });

  it("puts the placeholder back when every source of a generated profile is gone", async () => {
    const businessId = randomUUID();
    vi.mocked(loadBusinessProfileInput).mockResolvedValueOnce(profileInput({ profileSource: "generated", sources: [] }));
    const businessProfileWriter = writer("unused");
    await expect(handleJob(job(businessId), { domain, businessProfileWriter })).resolves.toEqual({ status: "completed", entityId: businessId });
    expect(resetGeneratedBusinessProfile).toHaveBeenCalledWith(domain, { businessId, businessName: "Maple Family Clinic" });
    expect(businessProfileWriter.write).not.toHaveBeenCalled();
  });

  it("writes unchanged knowledge again when someone asks", async () => {
    vi.mocked(loadBusinessProfileInput).mockResolvedValueOnce(profileInput({ profileSource: "generated", fingerprint: "same", currentFingerprint: "same" }));
    await expect(handleJob(job(randomUUID(), { force: true }), { domain, businessProfileWriter: writer("A fresh profile.") })).resolves.toMatchObject({ status: "completed" });
    expect(saveGeneratedBusinessProfile).toHaveBeenCalled();
  });

  it("keeps the old profile when the sources don't say what the business does", async () => {
    vi.mocked(loadBusinessProfileInput).mockResolvedValueOnce(profileInput());
    await expect(handleJob(job(randomUUID()), { domain, businessProfileWriter: writer(null) })).resolves.toMatchObject({ status: "skipped" });
    expect(saveGeneratedBusinessProfile).not.toHaveBeenCalled();
    expect(recordBusinessProfileGenerated).not.toHaveBeenCalled();
  });

  it("records only a stable error category when the model fails, then lets the job retry", async () => {
    const businessId = randomUUID();
    vi.mocked(loadBusinessProfileInput).mockResolvedValueOnce(profileInput());
    const businessProfileWriter: BusinessProfileWriter = { modelId: { provider: "openai", model: "gpt-6-luna" }, write: vi.fn(async () => { throw new Error("provider echoed: Family practice in Toronto"); }) };
    await expect(handleJob(job(businessId), { domain, businessProfileWriter })).rejects.toThrow();
    expect(recordAiGenerationEvent).toHaveBeenCalledWith(domain, expect.objectContaining({ businessId, operation: "business.profile", isError: true, error: "generation_failed" }));
  });

  it("skips without a text model", async () => {
    await expect(handleJob(job(randomUUID()), { domain })).resolves.toMatchObject({ status: "skipped" });
    expect(loadBusinessProfileInput).not.toHaveBeenCalled();
  });

  it.each([
    ["completed", "A fresh profile."],
    ["empty", null],
  ] as const)("reports %s to whoever asked for the regeneration", async (outcome, profile) => {
    const businessId = randomUUID();
    vi.mocked(loadBusinessProfileInput).mockResolvedValueOnce(profileInput({ profileSource: "generated" }));
    await handleJob(job(businessId, { force: true, reason: "operator_regenerate" }), { domain, businessProfileWriter: writer(profile) });
    expect(finishBusinessProfileRegenerate).toHaveBeenCalledWith(domain, { businessId, outcome });
  });

  it("reports a failed regeneration and still lets the job retry", async () => {
    const businessId = randomUUID();
    vi.mocked(loadBusinessProfileInput).mockResolvedValueOnce(profileInput());
    const businessProfileWriter: BusinessProfileWriter = { modelId: { provider: "openai", model: "gpt-6-luna" }, write: vi.fn(async () => { throw new Error("timeout"); }) };
    await expect(handleJob(job(businessId, { force: true, reason: "operator_regenerate" }), { domain, businessProfileWriter })).rejects.toThrow();
    expect(finishBusinessProfileRegenerate).toHaveBeenCalledWith(domain, { businessId, outcome: "failed" });
  });

  it("leaves the outcome alone for regenerations nobody asked for", async () => {
    vi.mocked(loadBusinessProfileInput).mockResolvedValueOnce(profileInput());
    await handleJob(job(randomUUID(), { reason: "knowledge_changed" }), { domain, businessProfileWriter: writer("A profile.") });
    expect(finishBusinessProfileRegenerate).not.toHaveBeenCalled();
  });
});
