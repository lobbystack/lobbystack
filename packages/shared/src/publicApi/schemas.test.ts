import { describe, expect, it } from "vitest";

import { AGENT_INSTRUCTIONS_MAX_LENGTH, AGENT_TEXT_MAX_LENGTH } from "../agentSettings";
import { CONTACT_PASSCODES_MAX_PER_REQUEST, KNOWLEDGE_UPLOAD_MAX_BYTES } from "./constants";
import { apiAgentSchema, apiCallSchema, apiMessageSchema, apiReceptionistSchema, apiAppointmentCreateSchema, apiAppointmentRescheduleSchema, apiContactCreateSchema, apiContactSchema, apiContactUpdateSchema, apiContactPasscodesGenerateSchema, apiContactPasscodesUpdateSchema, apiKnowledgeEntryCreateSchema, apiKnowledgeUploadCreateSchema, apiReceptionistUpdateSchema, apiCallRecordingSchema, apiKnowledgePassageSchema, apiKnowledgeQuestionAnswerSchema, apiKnowledgeQuestionSchema, apiKnowledgeSearchSchema, apiKnowledgeSourceDetailSchema, apiServiceCreateSchema, apiServiceSchema, apiServiceUpdateSchema, parseApiInput, apiCallDetailSchema } from "./schemas";
import { apiOperations } from "./operations";

// API and MCP clients get these details back as error.details, so a zod upgrade must not reword them.
describe("parseApiInput", () => {
  it("reports field problems with stable paths and messages", () => {
    expect(parseApiInput(apiContactCreateSchema, { name: "", phone: "123", email: "nope", locale: "de", timezone: 5, extra: 1 })).toEqual({
      ok: false,
      details: [
        { path: "name", message: "Too small: expected string to have >=1 characters" },
        { path: "phone", message: "Use E.164 format, for example +14165550134." },
        { path: "email", message: "Invalid email address" },
        { path: "locale", message: "Invalid option: expected one of \"en\"|\"fr\"|\"es\"|\"sr\"" },
        { path: "timezone", message: "Invalid input: expected string, received number" },
        { path: "(body)", message: "Unrecognized key: \"extra\"" },
      ],
    });
    expect(parseApiInput(apiAppointmentCreateSchema, { service_id: "11111111-1111-1111-1111-111111111111", starts_at: "2026-01-01 10:00", contact_id: "3f0f6f2e-7c1a-4b8e-9a5d-2c3b4a5d6e7f" })).toEqual({
      ok: false,
      details: [
        { path: "service_id", message: "Invalid UUID" },
        { path: "starts_at", message: "Invalid ISO datetime" },
      ],
    });
    expect(parseApiInput(apiContactCreateSchema, null)).toEqual({ ok: false, details: [{ path: "(body)", message: "Invalid input: expected object, received null" }] });
  });

  it("keeps the custom refinement messages", () => {
    expect(parseApiInput(apiContactCreateSchema, {})).toEqual({ ok: false, details: [{ path: "phone", message: "Provide a phone or an email." }] });
    expect(parseApiInput(apiAppointmentCreateSchema, { service_id: "3f0f6f2e-7c1a-4b8e-9a5d-2c3b4a5d6e7f", starts_at: "2026-01-01T10:00:00-04:00" })).toEqual({
      ok: false,
      details: [{ path: "contact_phone", message: "Provide contact_id or contact_phone." }],
    });
  });

  it("says Invalid input for an unknown knowledge entry type", () => {
    expect(parseApiInput(apiKnowledgeEntryCreateSchema, { type: "video" })).toEqual({ ok: false, details: [{ path: "type", message: "Invalid input" }] });
  });

  it("checks agent changes with the dashboard's limits", () => {
    expect(parseApiInput(apiReceptionistUpdateSchema, { summary: "Written by hand.", regenerate_summary: true })).toEqual({ ok: false, details: [{ path: "regenerate_summary", message: "Send summary or regenerate_summary, not both." }] });
    expect(parseApiInput(apiReceptionistUpdateSchema, { greeting: "  Hello.  ", transfer_number: null, regenerate_summary: true })).toEqual({ ok: true, data: { greeting: "Hello.", transfer_number: null, regenerate_summary: true } });
    expect(parseApiInput(apiReceptionistUpdateSchema, { voice_instructions: "x".repeat(AGENT_INSTRUCTIONS_MAX_LENGTH) }).ok).toBe(true);
    for (const bad of [
      { greeting: "x".repeat(AGENT_TEXT_MAX_LENGTH + 1) },
      { greeting: null },
      { transfer_number: "416-555-0134" },
      { transfer_mode: "sometimes" },
      { appointment_change_policy: { enabled: true } },
      { appointment_change_policy: { enabled: true, allow_cancel: true, allow_reschedule: true, verification_mode: "otp_required", extra: true } },
      // To remove instructions, send null.
      { voice_instructions: "" },
      { regenerate_summary: false },
      // The default caller language is locale on PATCH /business.
      { locale: "fr" },
    ]) expect(parseApiInput(apiReceptionistUpdateSchema, bad).ok, JSON.stringify(bad)).toBe(false);
  });

  it("takes upload file names that name a file, up to the shared size limit", () => {
    const upload = { file_name: "prices.pdf", content_type: "application/pdf", length: KNOWLEDGE_UPLOAD_MAX_BYTES, checksum_sha256: `${"A".repeat(43)}=` };
    expect(parseApiInput(apiKnowledgeUploadCreateSchema, upload).ok).toBe(true);
    expect(parseApiInput(apiKnowledgeUploadCreateSchema, { ...upload, file_name: ".env" }).ok).toBe(true);
    for (const fileName of [".", "..", " .. "]) {
      expect(parseApiInput(apiKnowledgeUploadCreateSchema, { ...upload, file_name: fileName })).toEqual({ ok: false, details: [{ path: "file_name", message: "Use the file's name, such as prices.pdf." }] });
    }
    expect(parseApiInput(apiKnowledgeUploadCreateSchema, { ...upload, length: KNOWLEDGE_UPLOAD_MAX_BYTES + 1 }).ok).toBe(false);
  });

  it("checks keypad PINs with the dashboard's rules, one message each", () => {
    const one = (passcode: unknown) => ({ passcodes: [{ contact_id: "3f0f6f2e-7c1a-4b8e-9a5d-2c3b4a5d6e7f", passcode }] });
    expect(parseApiInput(apiContactPasscodesUpdateSchema, one("480613"))).toEqual({ ok: true, data: one("480613") });
    expect(parseApiInput(apiContactPasscodesUpdateSchema, one(null))).toEqual({ ok: true, data: one(null) });
    for (const malformed of ["123", "123456789", "12a4", "١٢٣٤٥"]) expect(parseApiInput(apiContactPasscodesUpdateSchema, one(malformed)), malformed).toEqual({ ok: false, details: [{ path: "passcodes.0.passcode", message: "Use 4 to 8 digits." }] });
    for (const guessable of ["1111", "1234", "98765432"]) expect(parseApiInput(apiContactPasscodesUpdateSchema, one(guessable)), guessable).toEqual({ ok: false, details: [{ path: "passcodes.0.passcode", message: "Too easy to guess: avoid one digit repeated or digits in a row, such as 1111 or 1234." }] });
    expect(parseApiInput(apiContactPasscodesUpdateSchema, { passcodes: Array.from({ length: CONTACT_PASSCODES_MAX_PER_REQUEST + 1 }, () => one("480613").passcodes[0]) }).ok).toBe(false);
    expect(parseApiInput(apiContactPasscodesGenerateSchema, {})).toEqual({ ok: true, data: {} });
    for (const bad of [{ length: 3 }, { length: 9 }, { length: 4.5 }, { contact_ids: [] }, { contact_ids: ["x"] }, { all: true }]) expect(parseApiInput(apiContactPasscodesGenerateSchema, bad).ok, JSON.stringify(bad)).toBe(false);
  });

  it("accepts start times with or without seconds", () => {
    for (const starts_at of ["2026-10-09T14:00-04:00", "2026-10-09T18:00Z", "2026-10-09T14:00:00-04:00", "2026-10-09T18:00:00.000Z"]) {
      expect(parseApiInput(apiAppointmentRescheduleSchema, { starts_at })).toEqual({ ok: true, data: { starts_at } });
    }
    expect(parseApiInput(apiAppointmentRescheduleSchema, { starts_at: "2026-10-09T14:00" })).toEqual({ ok: false, details: [{ path: "starts_at", message: "Invalid ISO datetime" }] });
  });

  it("checks service bookable rules on create, update and response", () => {
    expect(parseApiInput(apiServiceCreateSchema, { name: "Brake pads", bookable: false })).toEqual({ ok: true, data: { name: "Brake pads", bookable: false } });
    expect(parseApiInput(apiServiceCreateSchema, { name: "Brake pads", bookable: false, duration_minutes: null })).toEqual({ ok: true, data: { name: "Brake pads", bookable: false, duration_minutes: null } });
    expect(parseApiInput(apiServiceCreateSchema, { name: "Haircut" })).toEqual({ ok: false, details: [{ path: "duration_minutes", message: "Required when bookable is true." }] });
    expect(parseApiInput(apiServiceCreateSchema, { name: "Brake pads", bookable: false, staff_ids: ["3f0f6f2e-7c1a-4b8e-9a5d-2c3b4a5d6e7f"] })).toEqual({ ok: false, details: [{ path: "staff_ids", message: "Price-only items take no staff assignments." }] });
    expect(parseApiInput(apiServiceUpdateSchema, { bookable: false, duration_minutes: null })).toEqual({ ok: true, data: { bookable: false, duration_minutes: null } });
    expect(apiServiceSchema.safeParse({
      id: "6f1d1a52-3c55-4a43-9f4b-0d4c1c1f0a11",
      name: "Brake pads",
      slug: "brake-pads",
      description: null,
      duration_minutes: null,
      bookable: false,
      active: true,
      staff_ids: [],
      calendar_event_type_id: null,
      sync_source: "manual",
      created_at: "2026-12-10T00:00:00.000Z",
      updated_at: "2026-12-10T00:00:00.000Z",
    }).success).toBe(true);
  });
});

describe("contact addresses", () => {
  it("takes an address on create and update, with every field optional", () => {
    const address = { lines: ["12 King St W", "Suite 400"], city: "Toronto", region: "ON", postal_code: "M5H 1A1", country: "CA" };
    expect(parseApiInput(apiContactCreateSchema, { phone: "+14165550134", address })).toEqual({ ok: true, data: { phone: "+14165550134", address } });
    expect(parseApiInput(apiContactUpdateSchema, { address: { city: " Paris " } })).toEqual({ ok: true, data: { address: { city: "Paris" } } });
    expect(parseApiInput(apiContactUpdateSchema, { address: {} })).toEqual({ ok: true, data: { address: {} } });
    expect(parseApiInput(apiContactUpdateSchema, { address: null })).toEqual({ ok: true, data: { address: null } });
  });

  it("refuses a country that isn't an ISO code, too many lines and unknown fields", () => {
    for (const country of ["ca", "CAN", "XX", "Canada"]) expect(parseApiInput(apiContactUpdateSchema, { address: { country } }).ok, country).toBe(false);
    expect(parseApiInput(apiContactUpdateSchema, { address: { lines: ["1", "2", "3", "4"] } }).ok).toBe(false);
    expect(parseApiInput(apiContactUpdateSchema, { address: { street: "12 King St W" } }).ok).toBe(false);
    expect(parseApiInput(apiContactUpdateSchema, { address: { postal_code: "x".repeat(33) } }).ok).toBe(false);
  });

  it("returns the address, or null when a contact has none", () => {
    const contact = { id: "6f1d1a52-3c55-4a43-9f4b-0d4c1c1f0a11", name: null, phone: null, email: null, locale: null, timezone: null, passcode: null, created_at: "2026-12-10T00:00:00.000Z", updated_at: "2026-12-10T00:00:00.000Z" };
    expect(apiContactSchema.safeParse({ ...contact, address: null }).success).toBe(true);
    expect(apiContactSchema.safeParse({ ...contact, address: { lines: [], city: "Toronto", region: null, postal_code: null, country: "CA" } }).success).toBe(true);
    expect(apiContactSchema.safeParse(contact).success).toBe(false);
  });
});

describe("agents", () => {
  const at = "2026-11-03T12:00:00.000Z";
  const agentId = "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";

  it("names the agent on calls and messages, or null when none is on record", () => {
    const call = { id: agentId, channel: "phone", status: "completed", outcome: "none", summary: null, end_reason: null, contact_id: null, caller_name: null, caller_phone: null, duration_seconds: null, recording_available: false, started_at: at, ended_at: null, created_at: at };
    const message = { id: agentId, status: "open", title: "Callback", body: "Call back", caller_name: null, callback_phone: null, callback_email: null, urgency: null, callback_window: null, channel: null, call_id: null, created_at: at, updated_at: at };
    for (const agent_id of [agentId, null]) {
      expect(apiCallSchema.parse({ ...call, agent_id }).agent_id).toBe(agent_id);
      expect(apiMessageSchema.parse({ ...message, agent_id }).agent_id).toBe(agent_id);
    }
    expect(apiCallSchema.safeParse({ ...call, agent_id: "front-desk" }).success).toBe(false);
  });

  it("shows an agent's own settings and leaves the business summary to /receptionist", () => {
    expect(Object.keys(apiAgentSchema.shape)).toEqual(expect.arrayContaining(["id", "name", "is_default", "paused", "created_at", ...Object.keys(apiReceptionistSchema.shape).filter((key) => !key.startsWith("summary"))]));
    expect(apiAgentSchema.shape).not.toHaveProperty("summary");
    expect(apiAgentSchema.shape).not.toHaveProperty("summary_source");
  });
});

describe("knowledge search, unanswered questions, messages and recordings", () => {
  const sourceId = "3f0f6f2e-7c1a-4b8e-9a5d-2c3b4a5d6e7f";

  it("takes a search query, trimmed, and an optional agent", () => {
    expect(parseApiInput(apiKnowledgeSearchSchema, { query: "  How much is Starter? ", agent_id: sourceId })).toEqual({ ok: true, data: { query: "How much is Starter?", agent_id: sourceId } });
    expect(parseApiInput(apiKnowledgeSearchSchema, { query: " " })).toMatchObject({ ok: false, details: [{ path: "query" }] });
    expect(parseApiInput(apiKnowledgeSearchSchema, { query: "parking", agent_id: "front desk" })).toMatchObject({ ok: false, details: [{ path: "agent_id" }] });
    expect(parseApiInput(apiKnowledgeSearchSchema, { query: "parking", limit: 3 })).toMatchObject({ ok: false });
  });

  it("takes an answer of up to 5,000 characters", () => {
    expect(parseApiInput(apiKnowledgeQuestionAnswerSchema, { answer: " Yes, behind the building. " })).toEqual({ ok: true, data: { answer: "Yes, behind the building." } });
    expect(parseApiInput(apiKnowledgeQuestionAnswerSchema, { answer: "x".repeat(5_001) })).toMatchObject({ ok: false, details: [{ path: "answer" }] });
    expect(parseApiInput(apiKnowledgeQuestionAnswerSchema, {})).toMatchObject({ ok: false, details: [{ path: "answer" }] });
  });

  it("describes passages, questions, a source's text and a recording link", () => {
    expect(apiKnowledgePassageSchema.parse({ kind: "document", source_id: sourceId, title: "Pricing", url: "https://example.com/pricing", content: "Starter is $49." })).toMatchObject({ url: "https://example.com/pricing" });
    expect(apiKnowledgePassageSchema.parse({ kind: "entry", source_id: sourceId, title: "Do you have parking?", url: null, content: "Behind the building." })).toMatchObject({ kind: "entry", url: null });
    expect(apiKnowledgePassageSchema.safeParse({ source_id: sourceId, title: "Pricing", url: null, content: "Starter is $49." }).success).toBe(false);
    expect(apiKnowledgeQuestionSchema.parse({ id: sourceId, question: "Do you park?", times_asked: 3, first_asked_at: "2026-11-01T10:00:00Z", last_asked_at: "2026-11-02T10:00:00Z", last_channel: "voice", last_call_id: null })).toMatchObject({ times_asked: 3 });
    expect(Object.keys(apiKnowledgeSourceDetailSchema.shape)).toEqual(expect.arrayContaining(["parent_id", "content", "content_truncated"]));
    expect(apiCallRecordingSchema.safeParse({ url: "not a url", expires_at: "2026-11-02T10:00:00Z", content_type: "audio/mpeg", file_name: "call.mp3", size_bytes: null }).success).toBe(false);
  });

  it("gives each new operation its scope", () => {
    expect([apiOperations.searchKnowledge.scope, apiOperations.listKnowledgeQuestions.scope, apiOperations.answerKnowledgeQuestion.scope, apiOperations.dismissKnowledgeQuestion.scope]).toEqual(["knowledge:read", "knowledge:read", "knowledge:write", "knowledge:write"]);
    expect(apiOperations.completeMessage.scope).toBe("messages:write");
    expect(apiOperations.getCallRecording.scope).toBe("calls:read");
    expect(apiOperations.listKnowledgeSources.params.map((param) => param.name)).toContain("parent_id");
    expect(apiOperations.getKnowledgeSource.response).toBe("KnowledgeSourceDetail");
  });
});

describe("apiCallDetailSchema transcript", () => {
  const line = { speaker: "receptionist", text: "I can book you in for Tuesday at", at: "2026-12-05T15:00:00.500Z" };

  it("gives each line its start time and whether the caller cut it off", () => {
    expect(apiCallDetailSchema.shape.transcript.element.safeParse({ ...line, interrupted: true }).success).toBe(true);
    expect(apiCallDetailSchema.shape.transcript.element.safeParse(line).success).toBe(false);
    expect(apiCallDetailSchema.shape.transcript.element.shape.at.description).toMatch(/^When the line started/);
  });
});
