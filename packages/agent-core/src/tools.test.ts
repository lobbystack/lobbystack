import { asSchema } from "ai";
import { demoSnapshot, type BusinessContextSnapshot, type KnowledgeSnippet } from "@lobbystack/shared";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ searchKnowledgeEvidence: vi.fn() }));

vi.mock("@lobbystack/domain", async () => ({
  searchKnowledgeEvidence: mocks.searchKnowledgeEvidence,
  searchAgentKnowledge: (await import("./knowledgeLookup.testing")).knowledgeLookupWith(mocks.searchKnowledgeEvidence),
  recordUnansweredQuestion: vi.fn(async () => null),
  bookForCaller: vi.fn(async () => ({ ok: true })),
  requestCancellationForCaller: vi.fn(async () => ({ ok: true, inboxItemId: "inbox_1" })),
  requestRescheduleForCaller: vi.fn(async () => ({ ok: true, inboxItemId: "inbox_2" })),
  resolveEmployee: vi.fn(),
  takeMessageForStaff: vi.fn(async () => ({ ok: true, inboxItemId: "inbox_3" })),
  webCallPhoneConfirmed: vi.fn(async () => false),
  requestWebCallPhoneCode: vi.fn(async () => ({ ok: true, checkId: "check_1" })),
  verifyWebCallPhoneCode: vi.fn(async () => ({ ok: true })),
}));

import { bookForCaller, recordUnansweredQuestion, requestCancellationForCaller, requestRescheduleForCaller, requestWebCallPhoneCode, resolveEmployee, searchKnowledgeEvidence, takeMessageForStaff, verifyWebCallPhoneCode, webCallPhoneConfirmed } from "@lobbystack/domain";
import { agentCapabilities, type Conversation } from "./capabilities";
import { createAgentTools, type AgentChannel } from "./tools";

const callControl = { transfer: vi.fn(async () => true), hangup: vi.fn(async () => undefined) };

// The booking fixtures use early October 2026: keep those times in the future.
vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));

describe("createAgentTools", () => {
  it("creates exactly the tools capabilities.ts offers", () => {
    const phoneCall: Conversation = { channel: "voice", callerPhone: "+14165550100", callId: "call_1", callControl };
    for (const [snapshot, conversation] of [
      [demoSnapshot, { channel: "web_chat" }],
      [demoSnapshot, phoneCall],
      [{ ...demoSnapshot, bookingMode: "request" }, phoneCall],
      [demoSnapshot, { channel: "web_voice", intakeOnly: true, callControl }],
      [demoSnapshot, { channel: "web_voice", callId: "call_web", callControl }],
      [demoSnapshot, { channel: "web_chat", testChat: true }],
    ] as Array<[BusinessContextSnapshot, Conversation]>) {
      expect(Object.keys(createAgentTools({ domain: { db: {} as never }, snapshot, ...conversation }))).toEqual(agentCapabilities(snapshot, conversation).tools);
    }
  });

  // GPT-Live said goodbye before it handed the call over, so a reply would be a second one.
  it("tells the agent a caller who is done gets no reply", () => {
    const endCall = createAgentTools({ domain: { db: {} as never }, channel: "voice", snapshot: demoSnapshot, callControl: { hangup: vi.fn() } }).endCall!;
    expect(endCall.description).toBe("End the call, only when the caller is done or is saying goodbye, with the reason caller_finished, or on a spam or abusive call, with spam or abuse. The voice model says goodbye when it hears the call is ending, so don't write a reply. Never end a call for anything else: a caller with an emergency or an urgent problem needs an answer.");
  });

  // An urgent problem the business handles is its job, such as a burst pipe for a plumber.
  it("transfers an urgent problem the business handles, under its transfer rules", () => {
    const transferCall = createAgentTools({ domain: { db: {} as never }, channel: "voice", snapshot: demoSnapshot, callControl }).transferCall!;
    expect(transferCall.description).toBe("Transfer the call to a person at the business when the caller asks for one or has an urgent problem the business handles, such as a burst pipe or a lockout. Never transfer for a danger the business doesn't handle, such as a medical emergency: that's for emergency services. The business's transfer rules decide whether it goes through.");
  });

  it("refuses a transfer the rules don't allow", async () => {
    const tools = createAgentTools({
      domain: { db: {} as never },
      channel: "voice",
      callControl,
      snapshot: { ...demoSnapshot, transferPolicy: { mode: "on_request", transferNumber: "+14165550199" } },
    });
    const execute = tools.transferCall!.execute! as (input: object, options: object) => Promise<unknown>;
    await expect(execute({ callerRequested: false, urgent: false }, { toolCallId: "1", messages: [] })).resolves.toMatchObject({ ok: false });
    expect(callControl.transfer).not.toHaveBeenCalled();
    await expect(execute({ callerRequested: true, urgent: false }, { toolCallId: "2", messages: [] })).resolves.toMatchObject({ ok: true });
    expect(callControl.transfer).toHaveBeenCalledWith("+14165550199");
  });
});

describe("transferCall to an employee", () => {
  const transferTo = (snapshot: Partial<BusinessContextSnapshot> = {}) => {
    callControl.transfer.mockClear();
    const tools = createAgentTools({
      domain: { db: {} as never },
      channel: "voice",
      callControl,
      snapshot: { ...demoSnapshot, transferPolicy: { mode: "on_request", transferNumber: "+14165550199" }, ...snapshot },
    });
    return tools.transferCall!.execute! as (input: object, options: object) => Promise<Record<string, unknown>>;
  };
  const ask = (employeeName: string) => ({ callerRequested: true, urgent: false, employeeName });

  it("transfers to the employee's own number", async () => {
    vi.mocked(resolveEmployee).mockResolvedValueOnce({ ok: true, staffId: "staff-ana", name: "Ana Petrović", phone: "+381641234567", services: [], timeOff: [] });
    await expect(transferTo()(ask("Ana"), { toolCallId: "1", messages: [] })).resolves.toEqual({ ok: true, transferring: true, employeeName: "Ana Petrović" });
    expect(callControl.transfer).toHaveBeenCalledWith("+381641234567");
  });

  it("falls back to the business's transfer number when the employee has none", async () => {
    vi.mocked(resolveEmployee).mockResolvedValueOnce({ ok: true, staffId: "staff-marko", name: "Marko", phone: null, services: [], timeOff: [] });
    await expect(transferTo()(ask("Marko"), { toolCallId: "1", messages: [] })).resolves.toMatchObject({ ok: true, employeeName: "Marko" });
    expect(callControl.transfer).toHaveBeenCalledWith("+14165550199");
  });

  it("follows the business's transfer rules, even for an employee with a number", async () => {
    vi.mocked(resolveEmployee).mockResolvedValue({ ok: true, staffId: "staff-ana", name: "Ana Petrović", phone: "+381641234567", services: [], timeOff: [] });
    for (const transferPolicy of [{ mode: "on_request" as const }, { mode: "never" as const, transferNumber: "+14165550199" }]) {
      expect(createAgentTools({ domain: { db: {} as never }, channel: "voice", callControl, snapshot: { ...demoSnapshot, transferPolicy } }).transferCall).toBeUndefined();
    }
    await expect(transferTo()({ callerRequested: false, urgent: false, employeeName: "Ana" }, { toolCallId: "1", messages: [] })).resolves.toMatchObject({ ok: false });
    expect(callControl.transfer).not.toHaveBeenCalled();
    vi.mocked(resolveEmployee).mockReset();
  });

  it("doesn't transfer to an employee who is off today", async () => {
    vi.mocked(resolveEmployee).mockResolvedValueOnce({ ok: true, staffId: "staff-ana", name: "Ana Petrović", phone: "+381641234567", services: [], timeOff: [{ startsOn: "2026-09-28", endsOn: "2026-10-09" }] });
    await expect(transferTo({ timezone: "UTC" })(ask("Ana"), { toolCallId: "1", messages: [] })).resolves.toEqual({ ok: false, reason: expect.stringContaining("Ana Petrović is off until Friday, October 9.") });
    expect(callControl.transfer).not.toHaveBeenCalled();
  });

  it("asks which employee the caller means when the name matches none or several", async () => {
    vi.mocked(resolveEmployee).mockResolvedValueOnce({ ok: false, employees: ["Ana Petrović", "Ana Ilić"] });
    const result = await transferTo()(ask("Ana"), { toolCallId: "1", messages: [] });
    expect(result).toEqual({ ok: false, reason: expect.stringContaining("The employees are: Ana Petrović, Ana Ilić") });
    expect(callControl.transfer).not.toHaveBeenCalled();
  });
});

// A website caller has no phone on record, so a message that needed one never saved.
describe("takeMessage", () => {
  const take = (input: object, conversation: { [key in keyof Conversation]?: Conversation[key] | undefined } = {}) => {
    vi.mocked(takeMessageForStaff).mockClear();
    const tools = createAgentTools({ domain: { db: {} as never }, snapshot: demoSnapshot, channel: "web_voice", callId: "call_1", ...conversation } as never);
    return (tools.takeMessage!.execute! as (input: object, options: object) => Promise<Record<string, unknown>>)({ message: "Wants a quote.", callerName: "Ada", ...input }, { toolCallId: "1", messages: [] });
  };

  it("saves a message with only an email", async () => {
    await expect(take({ callbackEmail: "ada@example.com" })).resolves.toEqual({ ok: true, inboxItemId: "inbox_3" });
    expect(takeMessageForStaff).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ channel: "web_voice", callbackEmail: "ada@example.com", callId: "call_1" }));
    expect(vi.mocked(takeMessageForStaff).mock.calls[0]![1]).not.toHaveProperty("callbackPhone");
  });

  it("saves a message with only a phone number, or the call's own", async () => {
    await expect(take({ callbackPhone: "+14165550134" })).resolves.toMatchObject({ ok: true });
    expect(vi.mocked(takeMessageForStaff).mock.calls[0]![1]).toMatchObject({ callbackPhone: "+14165550134" });
    expect(vi.mocked(takeMessageForStaff).mock.calls[0]![1]).not.toHaveProperty("callbackEmail");
    await expect(take({}, { channel: "voice", callerPhone: "+14165550100" })).resolves.toMatchObject({ ok: true });
    expect(vi.mocked(takeMessageForStaff).mock.calls[0]![1]).toMatchObject({ callbackPhone: "+14165550100" });
  });

  it("saves a message with both", async () => {
    await expect(take({ callbackPhone: "+14165550134", callbackEmail: "ada@example.com" })).resolves.toMatchObject({ ok: true });
    expect(vi.mocked(takeMessageForStaff).mock.calls[0]![1]).toMatchObject({ callbackPhone: "+14165550134", callbackEmail: "ada@example.com" });
  });

  it("refuses a message with neither, and says what to ask for", async () => {
    await expect(take({})).resolves.toEqual({ ok: false, reason: "Not saved: a message needs an email or a phone number. Ask the caller for one." });
    await expect(take({ callbackPhone: " ", callbackEmail: " " })).resolves.toMatchObject({ ok: false });
    await expect(take({}, { channel: "web_chat", callId: undefined, conversationId: "conv_1" })).resolves.toMatchObject({ ok: false });
    expect(takeMessageForStaff).not.toHaveBeenCalled();
  });

  it("needs no contact in an Instagram or text thread, where the team replies", async () => {
    await expect(take({}, { channel: "instagram", callId: undefined, conversationId: "conv_1" })).resolves.toMatchObject({ ok: true });
    await expect(take({}, { channel: "sms", callId: undefined, conversationId: "conv_1" })).resolves.toMatchObject({ ok: true });
  });

  it("rejects an email that isn't one, and tells the agent to save once the caller gives a contact", () => {
    const tool = createAgentTools({ domain: { db: {} as never }, snapshot: demoSnapshot, channel: "web_voice" }).takeMessage!;
    expect(tool.description).toContain("Save it as soon as the caller agrees and gives one, not at the end of the conversation.");
    const schema = tool.inputSchema as unknown as { safeParse(value: unknown): { success: boolean } };
    expect(schema.safeParse({ message: "Hi", callbackEmail: "ada@example.com" }).success).toBe(true);
    expect(schema.safeParse({ message: "Hi", callbackEmail: "ada at example" }).success).toBe(false);
  });
});

describe("requestAppointmentCancellation", () => {
  const operatorOnly = { appointmentChangePolicy: { enabled: true, allowCancel: true, allowReschedule: true, verificationMode: "operator_only" as const } };

  it("saves the caller's details as a request and says the appointment isn't cancelled", async () => {
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "web_voice", callId: "call_1", conversationId: "conversation_1", snapshot: { ...demoSnapshot, timezone: "America/Toronto" } });
    const execute = tools.requestAppointmentCancellation!.execute! as (input: object, options: object) => Promise<unknown>;
    await expect(execute({ callerName: "Milan", appointmentStartsAt: "2026-10-14T15:00", serviceName: "General Checkup", callbackPhone: "+14165550100", callbackEmail: " milan@example.com ", callbackEmailConfirmed: true }, { toolCallId: "1", messages: [] }))
      .resolves.toMatchObject({ ok: true, inboxItemId: "inbox_1", cancelled: false, status: expect.stringContaining("still booked") });
    expect(vi.mocked(requestCancellationForCaller).mock.lastCall?.[1]).toEqual({
      businessId: demoSnapshot.businessId, channel: "web_voice", timezone: "America/Toronto", callerName: "Milan",
      appointmentStartsAt: "2026-10-14T15:00", serviceName: "General Checkup", callbackPhone: "+14165550100", callbackEmail: "milan@example.com", callId: "call_1", conversationId: "conversation_1",
    });
  });

  // The team reads these notes in the business's language, not the caller's.
  it("asks for the notes in the business's language", async () => {
    const schema = async (locale: "en" | "sr") => {
      const tools = createAgentTools({ domain: { db: {} as never }, channel: "web_voice", snapshot: { ...demoSnapshot, defaultLocale: locale } });
      return JSON.stringify(await asSchema(tools.requestAppointmentCancellation!.inputSchema).jsonSchema);
    };
    expect(await schema("sr")).toContain("Write it in Serbian (Latin script), even when the caller spoke another language.");
    expect(await schema("en")).toContain("Write it in English, even when the caller spoke another language.");
  });

  it("prefers the team language over the customer language for those notes", async () => {
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "web_voice", snapshot: { ...demoSnapshot, defaultLocale: "en", teamLocale: "sr" } });
    expect(JSON.stringify(await asSchema(tools.requestAppointmentCancellation!.inputSchema).jsonSchema)).toContain("Write it in Serbian (Latin script)");
  });

  it("uses the trusted caller number and asks for a name before saving", async () => {
    vi.mocked(requestCancellationForCaller).mockClear();
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "voice", callerPhone: "+14165550100", snapshot: { ...demoSnapshot, ...operatorOnly } });
    const execute = tools.requestAppointmentCancellation!.execute! as (input: object, options: object) => Promise<unknown>;
    await expect(execute({ callerName: " " }, { toolCallId: "1", messages: [] })).resolves.toMatchObject({ ok: false });
    expect(requestCancellationForCaller).not.toHaveBeenCalled();
    await execute({ callerName: "Milan", callbackPhone: "" }, { toolCallId: "2", messages: [] });
    expect(vi.mocked(requestCancellationForCaller).mock.lastCall?.[1]).toMatchObject({ callerName: "Milan", callbackPhone: "+14165550100", channel: "voice" });
  });
});

describe("requestAppointmentReschedule", () => {
  const execute = (tools: ReturnType<typeof createAgentTools>) => tools.requestAppointmentReschedule!.execute! as (input: object, options: object) => Promise<unknown>;

  it("saves the wanted time as a request and says the appointment hasn't moved", async () => {
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "web_voice", callId: "call_1", conversationId: "conversation_1", snapshot: { ...demoSnapshot, timezone: "America/Toronto" } });
    await expect(execute(tools)({ callerName: "Milan", newStartsAt: "2099-10-16T11:00", appointmentStartsAt: "2099-10-14T15:00", serviceName: "General Checkup", callbackPhone: "+14165550100", callbackEmail: "milan@example.com", callbackEmailConfirmed: true }, { toolCallId: "1", messages: [] }))
      .resolves.toMatchObject({ ok: true, inboxItemId: "inbox_2", rescheduled: false, status: expect.stringContaining("keeps its current time") });
    expect(vi.mocked(requestRescheduleForCaller).mock.lastCall?.[1]).toEqual({
      businessId: demoSnapshot.businessId, channel: "web_voice", timezone: "America/Toronto", callerName: "Milan", newStartsAt: "2099-10-16T11:00",
      appointmentStartsAt: "2099-10-14T15:00", serviceName: "General Checkup", callbackPhone: "+14165550100", callbackEmail: "milan@example.com", callId: "call_1", conversationId: "conversation_1",
    });
  });

  // A website caller has no number on the call, so the team replies to the email they spelled.
  it("takes the email a website caller confirmed, on both requests, and rejects one that isn't an email", () => {
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "web_voice", snapshot: demoSnapshot });
    for (const name of ["requestAppointmentReschedule", "requestAppointmentCancellation"]) {
      const schema = tools[name]!.inputSchema as unknown as { safeParse(value: unknown): { success: boolean } };
      const request = { callerName: "Milan", newStartsAt: "2099-10-16T11:00" };
      expect(schema.safeParse({ ...request, callbackEmail: "milan@example.com" }).success).toBe(true);
      expect(schema.safeParse({ ...request, callbackEmail: "milan at example" }).success).toBe(false);
    }
  });

  // In text transcripts of a request handed over before the email was read
  // back, the request saved it anyway in 6 of 9 runs.
  it("on a call, saves a request with an email only once the caller confirmed it read back", async () => {
    const execute = (tools: ReturnType<typeof createAgentTools>, name: string) => tools[name]!.execute! as (input: object, options: object) => Promise<unknown>;
    const request = { callerName: "Milan", newStartsAt: "2099-10-16T11:00", callbackEmail: "milan@example.com" };
    const call = createAgentTools({ domain: { db: {} as never }, channel: "web_voice", snapshot: demoSnapshot });
    for (const [name, saves] of [["requestAppointmentReschedule", requestRescheduleForCaller], ["requestAppointmentCancellation", requestCancellationForCaller]] as const) {
      vi.mocked(saves).mockClear();
      for (const confirmed of [{}, { callbackEmailConfirmed: false }]) {
        await expect(execute(call, name)({ ...request, ...confirmed }, { toolCallId: "1", messages: [] })).resolves.toEqual({ ok: false, reason: "Not saved yet: read the email back to the caller letter by letter (milan@example.com) and save the request once they say it's right." });
      }
      expect(saves).not.toHaveBeenCalled();
      await expect(execute(call, name)({ ...request, callbackEmailConfirmed: true }, { toolCallId: "2", messages: [] })).resolves.toMatchObject({ ok: true });
      expect(vi.mocked(saves).mock.lastCall?.[1]).toMatchObject({ callbackEmail: "milan@example.com" });
    }

    // A visitor in a chat typed it, so there's nothing to read back.
    const chat = createAgentTools({ domain: { db: {} as never }, channel: "web_chat", conversationId: "conversation_1", snapshot: demoSnapshot });
    expect(JSON.stringify(await asSchema(chat.requestAppointmentReschedule!.inputSchema).jsonSchema)).not.toContain("callbackEmailConfirmed");
    vi.mocked(requestRescheduleForCaller).mockClear();
    await expect(execute(chat, "requestAppointmentReschedule")(request, { toolCallId: "3", messages: [] })).resolves.toMatchObject({ ok: true });
    expect(vi.mocked(requestRescheduleForCaller).mock.lastCall?.[1]).toMatchObject({ callbackEmail: "milan@example.com" });
  });

  it("asks for a name and a future time before saving, and uses the trusted caller number", async () => {
    vi.mocked(requestRescheduleForCaller).mockClear();
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "voice", callerPhone: "+14165550100", snapshot: demoSnapshot });
    await expect(execute(tools)({ callerName: " ", newStartsAt: "2099-10-16T11:00" }, { toolCallId: "1", messages: [] })).resolves.toMatchObject({ ok: false });
    await expect(execute(tools)({ callerName: "Milan", newStartsAt: "2020-01-01T11:00" }, { toolCallId: "2", messages: [] })).resolves.toMatchObject({ ok: false });
    expect(requestRescheduleForCaller).not.toHaveBeenCalled();
    await execute(tools)({ callerName: "Milan", newStartsAt: "2099-10-16T11:00" }, { toolCallId: "3", messages: [] });
    expect(vi.mocked(requestRescheduleForCaller).mock.lastCall?.[1]).toMatchObject({ callerName: "Milan", callbackPhone: "+14165550100", channel: "voice" });
  });
});

describe("bookAppointment", () => {
  const book = (startsAt: string) => {
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "voice", callerPhone: "+14165550100", snapshot: { ...demoSnapshot, timezone: "America/Toronto" } });
    const execute = tools.bookAppointment!.execute! as (input: object, options: object) => Promise<unknown>;
    return execute({ serviceName: "General Checkup", startsAt, contactName: "Milan" }, { toolCallId: "1", messages: [] });
  };

  it("books a time the caller accepted from the conversation, in the business's timezone", async () => {
    await expect(book("2026-10-06T10:00")).resolves.toMatchObject({ ok: true });
    expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).toMatchObject({ service: { name: "General Checkup" }, startsAt: "2026-10-06T10:00:00.000-04:00", contactName: "Milan", channel: "voice" });
  });

  it("returns the caller's existing booking for a repeated request, found by the call's own number", async () => {
    vi.mocked(bookForCaller).mockResolvedValueOnce({ ok: true, appointmentId: "appt_1", serviceName: "General Checkup", startsAt: "2026-10-06T10:00:00.000-04:00", alreadyBooked: true });
    await expect(book("2026-10-06T10:00")).resolves.toMatchObject({ ok: true, appointmentId: "appt_1", alreadyBooked: true });
    expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).toMatchObject({ contactPhone: "+14165550100", callerPhone: "+14165550100" });
  });

  it("never treats a typed or spoken number as the call's own", async () => {
    const run = (channel: AgentChannel, callId?: string) => {
      const tools = createAgentTools({ domain: { db: {} as never }, channel, ...(callId ? { callId } : {}), snapshot: demoSnapshot });
      return (tools.bookAppointment!.execute! as (input: object, options: object) => Promise<unknown>)({ serviceName: "General Checkup", startsAt: "2026-10-06T10:00", contactName: "Milan", contactPhone: "+14165550199", contactEmail: "milan@example.com", smsConsent: "not_asked" }, { toolCallId: "1", messages: [] });
    };
    await run("web_chat");
    expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).not.toHaveProperty("callerPhone");
    // A browser call finds only its own booking.
    await run("web_voice", "call_1");
    expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).toMatchObject({ callId: "call_1", contactPhone: "+14165550199" });
    expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).not.toHaveProperty("callerPhone");
  });

  // A website caller has no phone on record, and a meeting link comes by email.
  // A website caller gets the confirmation by email, and by text only when they want one and agree to texts.
  describe("a text confirmation on a website call", () => {
    const textingSnapshot = { ...demoSnapshot, bookingMode: "instant" as const };
    const bookOnWebsite = (channel: AgentChannel, input: Record<string, unknown>) => {
      vi.mocked(bookForCaller).mockClear();
      const tools = createAgentTools({ domain: { db: {} as never }, channel, callId: "call_web", snapshot: textingSnapshot });
      return { tools, booked: (tools.bookAppointment!.execute! as (input: object, options: object) => Promise<Record<string, unknown>>)({ serviceName: "General Checkup", startsAt: "2026-10-06T10:00", contactName: "Ada", contactEmail: "ada@example.com", ...input }, { toolCallId: "1", messages: [] }) };
    };

    it("books with the number and the answer to the texting question, and says whether a text comes", async () => {
      vi.mocked(webCallPhoneConfirmed).mockResolvedValueOnce(true);
      await expect(bookOnWebsite("web_voice", { contactPhone: "+14165550123", textConsent: "agreed" }).booked).resolves.toMatchObject({ ok: true, textConfirmation: "The caller will get a text confirming the booking at +14165550123." });
      expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).toMatchObject({ contactEmail: "ada@example.com", contactPhone: "+14165550123", smsConsent: "agreed" });
      expect(webCallPhoneConfirmed).toHaveBeenCalledWith(expect.anything(), { businessId: expect.any(String), callId: "call_web", phone: "+14165550123" });
      await expect(bookOnWebsite("web_voice", { contactPhone: "+14165550123", textConsent: "declined" }).booked).resolves.toMatchObject({ ok: true, textConfirmation: expect.stringContaining("didn't agree") });
      expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).toMatchObject({ smsConsent: "declined" });
      // Without a number, the email is the confirmation, and no answer is saved.
      await bookOnWebsite("web_voice", {}).booked;
      expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).not.toHaveProperty("smsConsent");
    });

    // Anyone can say a number, so it gets texts only once the caller reads back the code sent to it.
    it("won't book with a yes to texts for a number the caller hasn't confirmed", async () => {
      await expect(bookOnWebsite("web_voice", { contactPhone: "+14165550123", textConsent: "agreed" }).booked).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("sendTextCode") });
      expect(bookForCaller).not.toHaveBeenCalled();
    });

    it("texts a code to the number and checks the one the caller reads back", async () => {
      const { tools } = bookOnWebsite("web_voice", {});
      const run = (name: "sendTextCode" | "checkTextCode", input: object) => (tools[name]!.execute! as (input: object, options: object) => Promise<Record<string, unknown>>)(input, { toolCallId: "1", messages: [] });
      await expect(run("sendTextCode", { phone: "+14165550123" })).resolves.toMatchObject({ ok: true, result: expect.stringContaining("checkTextCode") });
      expect(requestWebCallPhoneCode).toHaveBeenCalledWith(expect.anything(), { businessId: expect.any(String), callId: "call_web", phone: "+14165550123" });
      await expect(run("checkTextCode", { phone: "+14165550123", code: "4 8 2 1" })).resolves.toMatchObject({ ok: true });
      expect(verifyWebCallPhoneCode).toHaveBeenCalledWith(expect.anything(), { businessId: expect.any(String), callId: "call_web", phone: "+14165550123", code: "4 8 2 1" });
      vi.mocked(verifyWebCallPhoneCode).mockResolvedValueOnce({ ok: false, reason: "mismatch", attemptsLeft: 1 });
      await expect(run("checkTextCode", { phone: "+14165550123", code: "1111" })).resolves.toMatchObject({ ok: false, reason: "That code doesn't match. Tell the caller, and ask them to read it again: 1 try left." });
      vi.mocked(requestWebCallPhoneCode).mockResolvedValueOnce({ ok: false, reason: "too_many_for_number" });
      await expect(run("sendTextCode", { phone: "+14165550123" })).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("Book without contactPhone") });
    });

    it("offers the code tools only on a website call with texts", () => {
      expect(Object.keys(bookOnWebsite("web_voice", {}).tools)).toEqual(expect.arrayContaining(["sendTextCode", "checkTextCode"]));
      expect(Object.keys(bookOnWebsite("web_chat", {}).tools)).not.toContain("sendTextCode");
      const phoneCall = createAgentTools({ domain: { db: {} as never }, channel: "voice", callerPhone: "+14165550100", callId: "call_1", callControl, snapshot: textingSnapshot });
      expect(Object.keys(phoneCall)).not.toContain("sendTextCode");
    });

    it("offers it only on a website call, for a business that sends texts", () => {
      expect(asSchema(bookOnWebsite("web_voice", {}).tools.bookAppointment!.inputSchema).jsonSchema).toMatchObject({ properties: { textConsent: expect.anything() } });
      expect(asSchema(bookOnWebsite("web_chat", {}).tools.bookAppointment!.inputSchema).jsonSchema).not.toMatchObject({ properties: { textConsent: expect.anything() } });
      const noTexts = createAgentTools({ domain: { db: {} as never }, channel: "web_voice", snapshot: { ...textingSnapshot, contactChannels: { email: "frontdesk@mapleclinic.example" } } });
      expect(asSchema(noTexts.bookAppointment!.inputSchema).jsonSchema).not.toMatchObject({ properties: { textConsent: expect.anything() } });
    });
  });

  describe("with a calendar event type", () => {
    const linkedSnapshot = { ...demoSnapshot, services: [...demoSnapshot.services, { id: "svc-demo", name: "Product demo", durationMinutes: 30, calendarLinked: true as const, meetingLink: true as const }] };
    const bookWith = (channel: AgentChannel, input: Record<string, unknown>, callerPhone?: string) => {
      vi.mocked(bookForCaller).mockClear();
      const tools = createAgentTools({ domain: { db: {} as never }, channel, snapshot: linkedSnapshot, ...(callerPhone ? { callerPhone } : {}) });
      return (tools.bookAppointment!.execute! as (input: object, options: object) => Promise<Record<string, unknown>>)({ startsAt: "2026-10-06T10:00", contactName: "Ada", ...input }, { toolCallId: "1", messages: [] });
    };

    it("needs an email on a website conversation, and books with only an email", async () => {
      for (const channel of ["web_voice", "web_chat"] as const) {
        // Only a caller who speaks spells it; in a chat the visitor typed it.
        await expect(bookWith(channel, { serviceName: "General Checkup" })).resolves.toMatchObject({ ok: false, reason: expect.stringContaining(channel === "web_voice" ? "Ask for the caller's email, have them spell it and read it back" : "Ask for the caller's email, check you have it as they typed it") });
        expect(bookForCaller).not.toHaveBeenCalled();
        await expect(bookWith(channel, { serviceName: "General Checkup", contactEmail: "ada@example.com" })).resolves.toMatchObject({ ok: true });
        expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).toMatchObject({ contactEmail: "ada@example.com" });
        expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).not.toHaveProperty("contactPhone");
      }
    });

    it("needs an email for a service with a meeting link, even on a phone call, and says the calendar sends it", async () => {
      await expect(bookWith("voice", { serviceName: "product demo" }, "+14165550100")).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("meeting link comes by email") });
      await expect(bookWith("voice", { serviceName: "Product demo", contactEmail: "ada@example.com" }, "+14165550100")).resolves.toMatchObject({ ok: true, emailConfirmation: "The calendar emails the confirmation and the meeting link to ada@example.com." });
      expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).toMatchObject({ contactPhone: "+14165550100", contactEmail: "ada@example.com" });
      // A phone call booking an ordinary service still needs no email.
      await expect(bookWith("voice", { serviceName: "General Checkup" }, "+14165550100")).resolves.toMatchObject({ ok: true });
    });

    it("ignores an employee for a service the calendar staffs", async () => {
      vi.mocked(resolveEmployee).mockClear();
      await expect(bookWith("voice", { serviceName: "Product demo", contactEmail: "ada@example.com", employeeName: "Ana" }, "+14165550100")).resolves.toMatchObject({ ok: true });
      expect(resolveEmployee).not.toHaveBeenCalled();
      expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).not.toHaveProperty("preferredStaffId");
    });
  });

  it("says the booking couldn't be completed when it fails unexpectedly", async () => {
    vi.mocked(bookForCaller).mockRejectedValueOnce(new Error("database is down"));
    await expect(book("2026-10-06T10:00")).resolves.toEqual({ ok: false, reason: "The booking could not be completed." });
  });

  it("keeps the instant of a findAvailability startsAt", async () => {
    await book("2026-10-06T14:00:00.000Z");
    expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).toMatchObject({ startsAt: "2026-10-06T10:00:00.000-04:00" });
  });

  it("uses the caller's number when the model sends an empty phone", async () => {
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "voice", callerPhone: "+14165550100", snapshot: demoSnapshot });
    const execute = tools.bookAppointment!.execute! as (input: object, options: object) => Promise<unknown>;
    await expect(execute({ serviceName: "General Checkup", startsAt: "2026-10-06T10:00", contactName: "Milan", contactPhone: "" }, { toolCallId: "1", messages: [] })).resolves.toMatchObject({ ok: true });
    expect(vi.mocked(bookForCaller).mock.lastCall?.[1]).toMatchObject({ contactPhone: "+14165550100" });
  });

  it("asks for the caller's name before booking", async () => {
    vi.mocked(bookForCaller).mockClear();
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "voice", callerPhone: "+14165550100", snapshot: demoSnapshot });
    const execute = tools.bookAppointment!.execute! as (input: object, options: object) => Promise<unknown>;
    await expect(execute({ serviceName: "General Checkup", startsAt: "2026-10-06T10:00", contactName: " " }, { toolCallId: "1", messages: [] })).resolves.toEqual({ ok: false, reason: "Ask for the caller's name before booking." });
    expect(bookForCaller).not.toHaveBeenCalled();
  });

  it("asks for a usable time instead of booking an unreadable one", async () => {
    vi.mocked(bookForCaller).mockClear();
    await expect(book("tomorrow at ten")).resolves.toMatchObject({ ok: false });
    expect(bookForCaller).not.toHaveBeenCalled();
  });
});

describe("getBusinessHours", () => {
  it("says a day that runs midnight to midnight is open 24 hours", async () => {
    const hours = [...demoSnapshot.hours.filter((window) => window.dayOfWeek !== 0), { dayOfWeek: 0, openMinutes: 0, closeMinutes: 1440 }];
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "web_chat", snapshot: { ...demoSnapshot, hours } });
    const execute = tools.getBusinessHours!.execute! as (input: object, options: object) => Promise<{ weekly: string[] }>;
    const { weekly } = await execute({}, { toolCallId: "1", messages: [] });
    expect(weekly[0]).toBe("Sunday: open 24 hours");
    expect(weekly[1]).toBe("Monday: 9:00 AM to 5:00 PM");
  });

  it("gives closures in the business's local time, like its hours", async () => {
    const closures = [{ startsAt: "2026-12-24T23:00:00.000Z", endsAt: "2026-12-25T23:00:00.000Z", reason: "Christmas Day" }];
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "web_chat", snapshot: { ...demoSnapshot, timezone: "Europe/Belgrade", closures } });
    const execute = tools.getBusinessHours!.execute! as (input: object, options: object) => Promise<unknown>;
    await expect(execute({}, { toolCallId: "1", messages: [] })).resolves.toMatchObject({
      upcomingClosures: [{ from: "2026-12-25T00:00:00.000+01:00", to: "2026-12-26T00:00:00.000+01:00", reason: "Christmas Day" }],
    });
  });
});

describe("getBusinessServices", () => {
  it("returns what the knowledge base says the business offers when it lists no services", async () => {
    vi.mocked(searchKnowledgeEvidence).mockResolvedValueOnce({ outcome: "found", matches: [{ title: "About", content: "An AI receptionist for small businesses." }] } as never);
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "voice", snapshot: { ...demoSnapshot, services: [] } });
    const execute = tools.getBusinessServices!.execute! as (input: object, options: object) => Promise<unknown>;
    await expect(execute({}, { toolCallId: "1", messages: [] })).resolves.toMatchObject({ services: [], knowledge: { outcome: "found", matches: [{ title: "About", text: "An AI receptionist for small businesses." }] } });
  });

  it("doesn't search when the business lists services", async () => {
    vi.mocked(searchKnowledgeEvidence).mockClear();
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "voice", snapshot: demoSnapshot });
    const execute = tools.getBusinessServices!.execute! as (input: object, options: object) => Promise<unknown>;
    const result = await execute({}, { toolCallId: "1", messages: [] }) as { services: unknown[]; knowledge?: unknown };
    expect(result.services.length).toBeGreaterThan(0);
    expect(result.knowledge).toBeUndefined();
    expect(searchKnowledgeEvidence).not.toHaveBeenCalled();
  });
});

describe("searchKnowledge", () => {
  it("searches as the agent the snapshot was projected for, and as the default agent from a flat one", async () => {
    vi.mocked(searchKnowledgeEvidence).mockClear();
    vi.mocked(searchKnowledgeEvidence).mockResolvedValue({ matches: [], mode: "hybrid", outcome: "empty", durationMs: 1 } as never);
    for (const [snapshot, agentId] of [[{ ...demoSnapshot, agentId: "agent-evening" }, "agent-evening"], [demoSnapshot, null]] as const) {
      const tools = createAgentTools({ domain: { db: {} as never }, channel: "sms", snapshot });
      await (tools.searchKnowledge!.execute! as (input: object, options: object) => Promise<unknown>)({ query: "parking" }, { toolCallId: "1", messages: [] });
      expect(vi.mocked(searchKnowledgeEvidence).mock.calls.at(-1)?.[1]).toMatchObject({ agentId });
    }
    vi.mocked(searchKnowledgeEvidence).mockReset();
  });

  const snippet = (title: string, content: string, priority = 0): KnowledgeSnippet => ({ id: title, title, content, tags: [], priority });
  const passage = (title: string, content = `${title} details`) => ({ chunkId: title, documentId: title, title, content, sourceUrl: null, sourceRevision: 1, sequence: 0 });
  const evidence = (titles: string[], content?: string) => ({ matches: titles.map((title) => passage(title, content)), mode: "hybrid" as const, outcome: titles.length ? "found" as const : "empty" as const, durationMs: 1 });
  // Long pasted text full of common words, like production snippets.
  const chatter = (topic: string) => snippet(topic, `What are the things you should know about ${topic}? You can ask us, and we are happy to help with the details.`);

  async function search(query: string, snippets: KnowledgeSnippet[], found: ReturnType<typeof evidence> | Error) {
    if (found instanceof Error) vi.mocked(searchKnowledgeEvidence).mockRejectedValueOnce(found);
    else vi.mocked(searchKnowledgeEvidence).mockResolvedValueOnce(found);
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "web_chat", snapshot: { ...demoSnapshot, knowledgeSnippets: snippets } });
    const execute = tools.searchKnowledge!.execute! as (input: object, options: object) => Promise<{ outcome: string; matches: Array<{ title: string; text: string }> }>;
    const result = await execute({ query }, { toolCallId: "1", messages: [] });
    return { outcome: result.outcome, titles: result.matches.map((match) => match.title) };
  }

  it.each([["web_chat", true], ["sms", true], ["instagram", true], ["voice", false], ["web_voice", false]] as const)("asks for a reranked search on %s: %s", async (channel, rerank) => {
    vi.mocked(searchKnowledgeEvidence).mockResolvedValueOnce(evidence(["Billing"]));
    const tools = createAgentTools({ domain: { db: {} as never }, channel, snapshot: demoSnapshot });
    const execute = tools.searchKnowledge!.execute! as (input: object, options: object) => Promise<{ outcome: string }>;
    await execute({ query: "How do I manage billing?" }, { toolCallId: "1", messages: [] });
    expect(searchKnowledgeEvidence).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ rerank }));
  });

  it("searches a caller's question and its translation in one call", async () => {
    vi.mocked(searchKnowledgeEvidence).mockResolvedValueOnce(evidence(["Pricing"]));
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "web_chat", snapshot: demoSnapshot });
    const execute = tools.searchKnowledge!.execute! as (input: object, options: object) => Promise<{ outcome: string }>;
    await execute({ query: "Combien coûte un appel ?", restatements: ["How much does a call cost?"] }, { toolCallId: "1", messages: [] });
    expect(searchKnowledgeEvidence).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ query: "Combien coûte un appel ?", restatements: ["How much does a call cost?"] }));
  });

  it("keeps every evidence match ahead of snippets that only share common words", async () => {
    const snippets = ["Welcome", "Team", "History", "Insurance", "Hours", "Directions", "Pets"].map(chatter);
    await expect(search("What are the parking rates?", snippets, evidence(["Parking", "Rates", "Garage"]))).resolves.toEqual({ outcome: "found", titles: ["Parking", "Rates", "Garage"] });
  });

  it("finds a text entry beyond the few the prompt lists", async () => {
    const snippets = [...Array.from({ length: 12 }, (_, index) => chatter(`Topic ${index}`)), snippet("Do you offer valet parking?", "Yes, valet parking is free on weekends.", -5)];
    await expect(search("valet parking", snippets, evidence([]))).resolves.toEqual({ outcome: "found", titles: ["Do you offer valet parking?"] });
  });

  it("returns no snippets for a query of only common words", async () => {
    const snippets = ["Welcome", "Team", "History"].map(chatter);
    await expect(search("what are the", snippets, evidence([]))).resolves.toEqual({ outcome: "empty", titles: [] });
    await expect(search("what are the", snippets, new Error("search down"))).resolves.toEqual({ outcome: "unavailable", titles: [] });
  });

  it("ranks relevant snippets with the evidence, a snippet first at each rank, within six matches", async () => {
    const snippets = [
      snippet("Clinic history", "The clinic opened in 1990.", 9),
      snippet("Parking fees", "Parking costs $5 a day. Fees are waived for seniors.", 1),
      snippet("Getting here", "Our downtown clinic has parking behind the building.", 0),
      snippet("Seniors", "Parking fees are waived for seniors.", 5),
      ...["Welcome", "Team"].map(chatter),
    ];
    await expect(search("Parking fees at the downtown clinic", snippets, evidence(["Garage", "Rates", "Map"]))).resolves.toEqual({ outcome: "found", titles: ["Getting here", "Garage", "Seniors", "Rates", "Parking fees", "Map"] });
    await expect(search("Parking fees at the downtown clinic", snippets, evidence(["Garage", "Rates", "Map", "Lot", "Street"]))).resolves.toEqual({ outcome: "found", titles: ["Getting here", "Garage", "Seniors", "Rates", "Parking fees", "Map"] });
  });

  it("falls back to relevant snippets when knowledge search fails", async () => {
    const snippets = [chatter("Welcome"), snippet("Parking", "Parking is available behind the building.")];
    await expect(search("Where can I park? Is parking free?", snippets, new Error("search down"))).resolves.toEqual({ outcome: "found", titles: ["Parking"] });
    await expect(search("Do you take insurance cards?", [snippet("Parking", "Parking is available behind the building.")], new Error("search down"))).resolves.toEqual({ outcome: "unavailable", titles: [] });
  });

  it("counts plurals and longer endings, but not unrelated words that share a short prefix", async () => {
    const snippets = [snippet("Car care", "We offer care plans for pets."), snippet("Fees", "Late fees are $10."), snippet("Lot", "The parking lot opens at 7.")];
    await expect(search("car", snippets, evidence([]))).resolves.toEqual({ outcome: "found", titles: ["Car care"] });
    await expect(search("car", [snippets[0]!].map((item) => ({ ...item, title: "Pets" })), evidence([]))).resolves.toEqual({ outcome: "empty", titles: [] });
    await expect(search("late fee", snippets, evidence([]))).resolves.toEqual({ outcome: "found", titles: ["Fees"] });
    await expect(search("park", snippets, evidence([]))).resolves.toEqual({ outcome: "found", titles: ["Lot"] });
  });

  it("keeps snippets and evidence within the token budget", async () => {
    // About 1,000 tokens each, like the longest pasted snippets in production.
    const long = (title: string) => snippet(title, `Parking rules for ${title}. ${"Visitors park in marked bays only. ".repeat(110)}`);
    const snippets = ["North lot", "South lot", "East lot", "West lot"].map(long);
    // Small evidence leaves room for two long snippets, not four.
    await expect(search("parking rules", snippets, evidence(["Garage"]))).resolves.toEqual({ outcome: "found", titles: ["North lot", "Garage", "South lot"] });
    // Long evidence and long snippets take turns until the budget is spent.
    const fullEvidence = evidence(["Garage", "Rates"], "Garage parking rates and hours. ".repeat(140));
    await expect(search("parking rules", snippets, fullEvidence)).resolves.toEqual({ outcome: "found", titles: ["North lot", "Garage"] });
    // The fallback path keeps the same budget.
    await expect(search("parking rules", snippets, new Error("search down"))).resolves.toEqual({ outcome: "found", titles: ["North lot", "South lot"] });
  });

  it("matches French, accented and Spanish queries to the right snippet", async () => {
    const snippets = [
      snippet("Stationnement", "Le stationnement est gratuit dans la cour arrière."),
      snippet("Stratégie", "Le cours MNGT 10407 porte sur la stratégie d'entreprise."),
      snippet("Horario", "El horario es de lunes a viernes. El precio de la consulta se paga al llegar."),
      snippet("Limpieza dental", "Una limpieza dental cuesta 90 dólares."),
    ];
    await expect(search("Quel est le numéro du cours de stratégie MNGT 10407 ?", snippets, evidence([]))).resolves.toEqual({ outcome: "found", titles: ["Stratégie"] });
    await expect(search("Où est le stationnement ?", snippets, evidence([]))).resolves.toEqual({ outcome: "found", titles: ["Stationnement"] });
    await expect(search("¿Cuál es el precio de la limpieza dental?", snippets, evidence([]))).resolves.toEqual({ outcome: "found", titles: ["Limpieza dental"] });
  });
});

describe("unanswered questions", () => {
  const evidence = (outcome: "found" | "empty" | "unavailable") => ({
    matches: outcome === "found" ? [{ chunkId: "c", documentId: "d", title: "Parking", content: "Parking is free.", sourceUrl: null, sourceRevision: 1, sequence: 0 }] : [],
    mode: "hybrid" as const,
    outcome,
    durationMs: 1,
  });
  const searchOn = async (conversation: Conversation, found: ReturnType<typeof evidence> | Error, query = "Do you validate parking?", options: { savesInAnswer?: boolean } = {}) => {
    vi.mocked(recordUnansweredQuestion).mockClear();
    if (found instanceof Error) vi.mocked(searchKnowledgeEvidence).mockRejectedValueOnce(found);
    else vi.mocked(searchKnowledgeEvidence).mockResolvedValueOnce(found);
    const tools = createAgentTools({ domain: { db: {} as never }, snapshot: { ...demoSnapshot, knowledgeSnippets: [] }, ...conversation }, options);
    const execute = tools.searchKnowledge!.execute! as (input: object, options: object) => Promise<{ outcome: string }>;
    const result = await execute({ query }, { toolCallId: "1", messages: [] });
    // The save runs after the reply; let it start.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return result;
  };

  it("saves a question the knowledge base has no answer for, with the call or chat it came from", async () => {
    await expect(searchOn({ channel: "voice", callId: "call_1", conversationId: "conversation_1", callerPhone: "+14165550100", callControl }, evidence("empty"))).resolves.toMatchObject({ outcome: "empty" });
    expect(recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), { businessId: demoSnapshot.businessId, question: "Do you validate parking?", channel: "voice", callId: "call_1", conversationId: "conversation_1" });

    await searchOn({ channel: "web_chat", conversationId: "chat_1" }, evidence("empty"));
    expect(recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), { businessId: demoSnapshot.businessId, question: "Do you validate parking?", channel: "web_chat", conversationId: "chat_1" });
  });

  // A call's structured answer says whether the business's information
  // answered, so the call saves from it, not from the search.
  it("saves nothing from an empty search when the answer carries the question", async () => {
    await expect(searchOn({ channel: "web_voice", callId: "call_1", callControl }, evidence("empty"), undefined, { savesInAnswer: true })).resolves.toMatchObject({ outcome: "empty" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(recordUnansweredQuestion).not.toHaveBeenCalled();
  });

  it("saves nothing from a test chat", async () => {
    await expect(searchOn({ channel: "web_chat", testChat: true }, evidence("empty"))).resolves.toMatchObject({ outcome: "empty" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(recordUnansweredQuestion).not.toHaveBeenCalled();
  });

  it("saves nothing when the knowledge base answers, the search fails, or the call is a prospect demo", async () => {
    await expect(searchOn({ channel: "web_chat" }, evidence("found"))).resolves.toMatchObject({ outcome: "found" });
    expect(recordUnansweredQuestion).not.toHaveBeenCalled();
    await expect(searchOn({ channel: "web_chat" }, evidence("unavailable"))).resolves.toMatchObject({ outcome: "unavailable" });
    expect(recordUnansweredQuestion).not.toHaveBeenCalled();
    await expect(searchOn({ channel: "web_chat" }, new Error("search down"))).resolves.toMatchObject({ outcome: "unavailable" });
    expect(recordUnansweredQuestion).not.toHaveBeenCalled();
    await expect(searchOn({ channel: "web_voice", intakeOnly: true, callControl }, evidence("empty"))).resolves.toMatchObject({ outcome: "empty" });
    expect(recordUnansweredQuestion).not.toHaveBeenCalled();
  });

  it("doesn't save the lookup getBusinessServices makes for itself", async () => {
    vi.mocked(recordUnansweredQuestion).mockClear();
    vi.mocked(searchKnowledgeEvidence).mockResolvedValueOnce(evidence("empty"));
    const tools = createAgentTools({ domain: { db: {} as never }, channel: "voice", snapshot: { ...demoSnapshot, services: [], knowledgeSnippets: [] } });
    const execute = tools.getBusinessServices!.execute! as (input: object, options: object) => Promise<unknown>;
    await execute({}, { toolCallId: "1", messages: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recordUnansweredQuestion).not.toHaveBeenCalled();
  });

  describe("saveUnansweredQuestion", () => {
    const save = async (conversation: Conversation, messages: unknown[] = []) => {
      vi.mocked(recordUnansweredQuestion).mockClear();
      const tools = createAgentTools({ domain: { db: {} as never }, snapshot: demoSnapshot, ...conversation });
      const result = await (tools.saveUnansweredQuestion!.execute! as (input: object, options: object) => Promise<unknown>)({ question: "Which license is it under?" }, { toolCallId: "1", messages });
      await new Promise((resolve) => setTimeout(resolve, 0));
      return result;
    };
    const searchResult = (outcome: string) => ({ role: "tool", content: [{ type: "tool-result", toolCallId: "search", toolName: "searchKnowledge", output: { type: "json", value: { outcome, matches: [] } } }] });

    it("saves a question the agent couldn't answer, from a call or a chat", async () => {
      await expect(save({ channel: "web_voice", callId: "call_web", conversationId: "conversation_web", callControl }, [searchResult("found")])).resolves.toEqual({ ok: true });
      expect(recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), { businessId: demoSnapshot.businessId, question: "Which license is it under?", channel: "web_voice", callId: "call_web", conversationId: "conversation_web" });
      await save({ channel: "web_chat", conversationId: "chat_1" }, [{ role: "user", content: "Which license is it under?" }, searchResult("found")]);
      expect(recordUnansweredQuestion).toHaveBeenCalledWith(expect.anything(), { businessId: demoSnapshot.businessId, question: "Which license is it under?", channel: "web_chat", conversationId: "chat_1" });
    });

    it("doesn't save the question again right after a search that found nothing saved it", async () => {
      await save({ channel: "web_chat", conversationId: "chat_1" }, [{ role: "user", content: "Which license is it under?" }, searchResult("empty")]);
      expect(recordUnansweredQuestion).not.toHaveBeenCalled();
    });

    it("saves one question per request, with other tools in between", async () => {
      const hours = { role: "tool", content: [{ type: "tool-result", toolCallId: "hours", toolName: "getBusinessHours", output: { type: "json", value: { openNow: true } } }] };
      const asked = { role: "user", content: "Which license is it under?" };
      const saved = { role: "tool", content: [{ type: "tool-result", toolCallId: "save", toolName: "saveUnansweredQuestion", output: { type: "json", value: { ok: true } } }] };
      await save({ channel: "web_chat", conversationId: "chat_1" }, [asked, searchResult("empty"), hours]);
      expect(recordUnansweredQuestion).not.toHaveBeenCalled();
      // The empty search saved the question in its own words.
      await expect(save({ channel: "web_chat", conversationId: "chat_1" }, [asked, searchResult("empty"), searchResult("found"), hours])).resolves.toEqual({ ok: true });
      expect(recordUnansweredQuestion).not.toHaveBeenCalled();
      await save({ channel: "web_chat", conversationId: "chat_1" }, [asked, searchResult("found"), saved, searchResult("found")]);
      expect(recordUnansweredQuestion).not.toHaveBeenCalled();
      // An empty search or a save for an earlier message was about another question.
      await save({ channel: "web_chat", conversationId: "chat_1" }, [{ role: "user", content: "Do you have parking?" }, searchResult("empty"), saved, asked, searchResult("found")]);
      expect(recordUnansweredQuestion).toHaveBeenCalledOnce();
      // A search for an earlier message was about another question, so this one wasn't searched.
      await expect(save({ channel: "web_chat", conversationId: "chat_1" }, [{ role: "user", content: "Do you have parking?" }, searchResult("found"), asked, hours])).resolves.toMatchObject({ ok: false });
      expect(recordUnansweredQuestion).not.toHaveBeenCalled();
    });

    // A chat on 2026-12-07 saved "which model powers website chat" without a
    // search, though the Help Center answers it.
    it("refuses a save with no search since the person's message, and tells the agent to search first", async () => {
      for (const conversation of [{ channel: "web_chat", conversationId: "chat_1" }, { channel: "sms", conversationId: "sms_1" }, { channel: "web_voice", callId: "call_web", callControl }] as Conversation[]) {
        await expect(save(conversation, [{ role: "user", content: "Which LLM powers your website chat?" }])).resolves.toEqual({ ok: false, reason: expect.stringContaining("search for it with searchKnowledge first") });
        expect(recordUnansweredQuestion).not.toHaveBeenCalled();
        await expect(save(conversation)).resolves.toMatchObject({ ok: false });
        expect(recordUnansweredQuestion).not.toHaveBeenCalled();
      }
    });

    // A failed search says nothing about what the business's knowledge covers.
    it("saves nothing right after a search that failed, and says why", async () => {
      await expect(save({ channel: "web_voice", callId: "call_web", callControl }, [searchResult("unavailable")])).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("the search failed") });
      const thrown = { role: "tool", content: [{ type: "tool-result", toolCallId: "search", toolName: "searchKnowledge", output: { type: "error-text", value: "database down" } }] };
      await expect(save({ channel: "web_chat" }, [thrown])).resolves.toMatchObject({ ok: false });
      expect(recordUnansweredQuestion).not.toHaveBeenCalled();
    });

    // A message used to be the listed way to handle a question the agent
    // couldn't answer, so the question never reached the list.
    it("comes before a message for a question the agent couldn't answer", () => {
      for (const conversation of [{ channel: "voice", callControl }, { channel: "web_chat" }] as Conversation[]) {
        const description = createAgentTools({ domain: { db: {} as never }, snapshot: demoSnapshot, ...conversation }).takeMessage!.description;
        expect(description).not.toContain("a question you couldn't answer, or");
        expect(description).toContain("save that question with saveUnansweredQuestion before you offer a message");
      }
      // A prospect demo takes messages but saves no questions.
      const demo = createAgentTools({ domain: { db: {} as never }, snapshot: demoSnapshot, channel: "web_voice", intakeOnly: true, callControl }).takeMessage!.description;
      expect(demo).not.toContain("saveUnansweredQuestion");
    });

    it("isn't offered on a prospect demo or a test chat", () => {
      for (const conversation of [{ channel: "web_voice", intakeOnly: true, callControl }, { channel: "web_chat", testChat: true }] as Conversation[]) {
        expect(createAgentTools({ domain: { db: {} as never }, snapshot: demoSnapshot, ...conversation }).saveUnansweredQuestion).toBeUndefined();
      }
    });

    // On a call the save's result is the whole answer, so the part the agent could answer goes in it.
    // The agent writes its reply after saving, with the part of the answer it
    // has, so the tool takes only the question on every channel.
    it("takes only the question, and leaves the reply to the agent, on every channel", () => {
      for (const channel of ["voice", "web_voice", "web_chat"] as const) {
        const tool = createAgentTools({ domain: { db: {} as never }, snapshot: demoSnapshot, channel, callControl }).saveUnansweredQuestion!;
        expect(Object.keys((tool.inputSchema as unknown as { shape: object }).shape)).toEqual(["question"]);
        expect(tool.description).toContain("Use it when you tell the person the business's information doesn't answer what they asked, for that part only. Not for anything you answered, fully or by a plain conclusion from a fact");
        expect(tool.description).not.toContain("don't write a reply");
      }
    });
  });

  it("answers without waiting for the save, and only logs when it fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let finishSave: (() => void) | undefined;
    vi.mocked(recordUnansweredQuestion).mockImplementationOnce(() => new Promise((_, reject) => { finishSave = () => reject(new Error("database down")); }));
    await expect(searchOn({ channel: "web_chat" }, evidence("empty"))).resolves.toMatchObject({ outcome: "empty" });
    finishSave?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warn).toHaveBeenCalledWith("[knowledge] couldn't save an unanswered question", "database down");
    warn.mockRestore();
  });
});
