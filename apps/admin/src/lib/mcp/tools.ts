import type { StandardSchemaWithJSON, ToolAnnotations } from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  cancelAppointmentForApi,
  createAppointmentForApi,
  createContactForApi,
  createKnowledgeEntryForApi,
  getAppointmentForApi,
  getAvailabilityForApi,
  getBusinessForApi,
  getCallForApi,
  getContactForApi,
  listAppointmentsForApi,
  listCallsForApi,
  listContactsForApi,
  listMessagesForApi,
  listServicesForApi,
  listStaffForApi,
  PublicApiError,
  rescheduleAppointmentForApi,
  updateBusinessForApi,
  updateContactForApi,
  type ApiCaller,
  type DomainContext,
} from "@lobbystack/domain";
import {
  PUBLIC_API_AVAILABILITY_MAX_DAYS,
  PUBLIC_API_DEFAULT_PAGE_SIZE,
  PUBLIC_API_MAX_PAGE_SIZE,
  apiAppointmentCreateSchema,
  apiAppointmentRescheduleSchema,
  apiAppointmentSchema,
  apiAvailabilitySlotSchema,
  apiBusinessSchema,
  apiBusinessUpdateSchema,
  apiCallDetailSchema,
  apiCallSchema,
  apiContactAddressInputSchema,
  apiContactCreateSchema,
  apiContactSchema,
  apiContactUpdateSchema,
  apiKnowledgeEntryCreateSchema,
  apiKnowledgeEntrySchema,
  apiMessageSchema,
  apiPageSchema,
  apiServiceSchema,
  apiStaffSchema,
  parseApiInput,
  apiOperations,
  weekdays,
  type ApiKeyScope,
  type ApiOperation,
  type ApiOperationId,
  CURRENT_MCP_TOOLS_VERSION,
  MCP_TOOLS_VERSIONS,
  type McpToolsVersion,
} from "@lobbystack/shared";

import { SUPPORTED_LOCALES } from "../locale";
import { contractSchema } from "./contract-schema";
import { generatedTools } from "./generated-tools";
import { handWrittenToolNames } from "./tool-catalog";

// The LobbyStack MCP tools. Each tool maps to one v1 operation and requires
// the same scope. Most come from the operation registry (generated-tools.ts).
// The ones below are written by hand: they keep the names and inputs MCP
// clients already use, and call the v1 domain operation the REST handler
// calls. Request bodies are checked against the v1 contract schemas, so a tool
// accepts exactly what the matching REST endpoint accepts.

/** The v1 domain operations the tools call. Tests replace them to check the mapping. */
export const mcpOperations = {
  getBusinessForApi,
  updateBusinessForApi,
  listServicesForApi,
  listStaffForApi,
  listCallsForApi,
  getCallForApi,
  listContactsForApi,
  getContactForApi,
  createContactForApi,
  updateContactForApi,
  listAppointmentsForApi,
  getAppointmentForApi,
  getAvailabilityForApi,
  createAppointmentForApi,
  cancelAppointmentForApi,
  rescheduleAppointmentForApi,
  listMessagesForApi,
  createKnowledgeEntryForApi,
};

export type McpOperations = typeof mcpOperations;

export type McpToolRun = { context: DomainContext; caller: ApiCaller; operations: McpOperations; scopes: readonly ApiKeyScope[] };

type ToolInput = z.ZodObject;

type ToolDefinition<Input extends ToolInput> = {
  /** From handWrittenToolNames, by the operation, so the marketing page's list and the server can't disagree. */
  name: string;
  title: string;
  description: string;
  /** The v1 operation this tool performs. Its scope, and for creating operations its idempotency records, are shared with REST. */
  operation: ApiOperationId;
  annotations: ToolAnnotations;
  inputSchema: Input;
  outputSchema: StandardSchemaWithJSON;
  /** For idempotent operations: the JSON body the matching REST request would send, used for the idempotency hash. */
  restBody?: (input: z.output<Input>) => Record<string, unknown>;
  run: (run: McpToolRun, input: z.output<Input>) => Promise<Record<string, unknown>>;
};

export type McpTool<Input extends ToolInput = ToolInput> = ToolDefinition<Input> & {
  scope: ApiKeyScope;
  /** Creating tools accept an optional idempotency_key, shared with the REST Idempotency-Key for the same operation. */
  idempotent: boolean;
};

function tool<Input extends ToolInput>(input: Omit<ToolDefinition<Input>, "name">): McpTool {
  const name = handWrittenToolNames[input.operation];
  if (!name) throw new Error(`Name the MCP tool for ${input.operation} in handWrittenToolNames.`);
  const definition: ToolDefinition<Input> = { ...input, name };
  const operation: ApiOperation = apiOperations[definition.operation];
  const idempotent = operation.idempotent === true;
  if (idempotent && !definition.restBody) throw new Error(`MCP tool ${definition.name} needs restBody for idempotency.`);
  return { ...definition, scope: operation.scope, idempotent } as unknown as McpTool;
}

/** Validates a request body against a v1 contract schema, exactly as the REST API does. */
export function contractBody<T>(schema: Parameters<typeof parseApiInput<T>>[0], value: unknown): T {
  const parsed = parseApiInput(schema, value);
  if (!parsed.ok) throw new PublicApiError(400, "invalid_request", `The input is invalid: ${parsed.details.map((detail) => `${detail.path}: ${detail.message}`).join("; ")}`, parsed.details);
  return parsed.data;
}

/** Drops keys whose value is undefined so strict contract schemas see only what the model sent. */
export function defined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}

const readOnly: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const creates: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const updates: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

const uuid = (what: string) => z.uuid().describe(`The ${what} id (UUID).`);
const pageInput = {
  limit: z.number().int().min(1).max(PUBLIC_API_MAX_PAGE_SIZE).optional().describe(`How many items to return, 1 to ${PUBLIC_API_MAX_PAGE_SIZE}. Defaults to ${PUBLIC_API_DEFAULT_PAGE_SIZE}.`),
  cursor: z.string().optional().describe("The next_cursor value from the previous page. Omit it for the first page."),
};
const timestampInput = (description: string) => z.iso.datetime({ offset: true }).optional().describe(`${description} ISO 8601 with a Z or numeric offset, for example 2026-09-26T00:00:00-04:00.`);
const idempotencyKeyInput = z.string().min(1).max(255).regex(/^[\x21-\x7e]+$/, "Use visible ASCII characters only.").optional().describe("Optional. A unique value you choose, such as a UUID. Retrying with the same value within 24 hours returns the first result instead of creating a duplicate.");

const hoursWindowInput = z.object({
  day: z.enum(weekdays).describe("Day of the week in lowercase English, for example monday."),
  open: z.string().describe("Opening time as 24-hour HH:MM in the business time zone, for example 09:00."),
  close: z.string().describe("Closing time as 24-hour HH:MM, for example 17:30. Use 24:00 for midnight."),
});

const knowledgeTypes = ["faq", "text"] as const;

// The REST request body each creating tool stands for. Both transports hash
// this body for idempotency, so a retry on either replays the first result.
type Args = Record<string, unknown>;
const pick = (input: Args, keys: string[]) => defined(Object.fromEntries(keys.map((key) => [key, input[key]])));
const contactBody = (input: Args) => pick(input, ["name", "phone", "email", "locale", "timezone", "address"]);
const bookingBody = (input: Args) => pick(input, ["service_id", "starts_at", "contact_id", "contact_phone", "contact_name", "staff_id", "sms_consent"]);
const knowledgeBody = (input: Args) => (input.type === "faq" ? pick(input, ["type", "question", "answer"]) : pick(input, ["type", "title", "content"]));

/** The hand-written tools: each one is its operation's whole override, input and run included. */
export const handWrittenMcpTools: McpTool[] = [
  tool({
    title: "Get business profile",
    description: "Returns the business name, time zone, default caller language, website, opening hours and booking_mode. Other times on this server are in UTC. Appointments can be booked and moved directly only when booking_mode is instant.",
    operation: "getBusiness",
    annotations: readOnly,
    inputSchema: z.object({}),
    outputSchema: contractSchema(apiBusinessSchema),
    run: async ({ context, caller, operations }) => await operations.getBusinessForApi(context, caller),
  }),
  tool({
    title: "List services",
    description: "Lists the active services customers can book, with each service's id and duration in minutes.",
    operation: "listServices",
    annotations: readOnly,
    inputSchema: z.object({}),
    outputSchema: contractSchema(apiPageSchema(apiServiceSchema)),
    run: async ({ context, caller, operations }) => ({ data: await operations.listServicesForApi(context, caller), next_cursor: null, has_more: false }),
  }),
  tool({
    title: "List staff",
    description: "Lists the people who take appointments, with each one's id and the services they can be booked for. Only active staff take bookings.",
    operation: "listStaff",
    annotations: readOnly,
    inputSchema: z.object({}),
    outputSchema: contractSchema(apiPageSchema(apiStaffSchema)),
    run: async ({ context, caller, operations }) => ({ data: await operations.listStaffForApi(context, caller), next_cursor: null, has_more: false }),
  }),
  tool({
    title: "Replace opening hours",
    description: "Replaces the whole week of opening hours. Every day that should be open must be sent; any day left out becomes closed. Times are in the business time zone. Returns the updated business.",
    operation: "updateBusiness",
    annotations: updates,
    inputSchema: z.object({
      hours: z.array(hoursWindowInput).max(28).describe("One entry per opening window. A day with a break, such as lunch, has two entries. An empty list closes the business every day."),
    }),
    outputSchema: contractSchema(apiBusinessSchema),
    run: async ({ context, caller, operations }, input) => await operations.updateBusinessForApi(context, caller, contractBody(apiBusinessUpdateSchema, { hours: input.hours })),
  }),
  tool({
    title: "List calls",
    description: "Lists calls the receptionist handled, newest first, with outcome, summary and caller details. Filter by start time; a day in the business time zone runs from its local midnight to the next, with the zone's offset. outcome is appointment_booked, booking_incomplete, message_taken, conversation, answered_by_team or none. Transcripts aren't included.",
    operation: "listCalls",
    annotations: readOnly,
    inputSchema: z.object({
      started_after: timestampInput("Only calls that started at or after this time."),
      started_before: timestampInput("Only calls that started before this time."),
      ...pageInput,
    }),
    outputSchema: contractSchema(apiPageSchema(apiCallSchema)),
    run: async ({ context, caller, operations }, input) => await operations.listCallsForApi(context, caller, defined({
      limit: input.limit,
      cursor: input.cursor,
      startedAfter: input.started_after ? new Date(input.started_after) : undefined,
      startedBefore: input.started_before ? new Date(input.started_before) : undefined,
    })),
  }),
  tool({
    title: "Get a call with transcript",
    description: "Returns one call with its full transcript, in order. Transcripts removed by the retention policy come back empty.",
    operation: "getCall",
    annotations: readOnly,
    inputSchema: z.object({ call_id: uuid("call") }),
    outputSchema: contractSchema(apiCallDetailSchema),
    run: async ({ context, caller, operations }, input) => await operations.getCallForApi(context, caller, input.call_id),
  }),
  tool({
    title: "Search contacts",
    description: "Finds contacts, newest first. Filter by exact phone number (E.164, for example +14165550134), exact email, or part of the name. With no filter it lists every contact.",
    operation: "listContacts",
    annotations: readOnly,
    inputSchema: z.object({
      phone: z.string().optional().describe("Exact phone number in E.164 format, for example +14165550134."),
      email: z.string().optional().describe("Exact email address. Case does not matter."),
      name: z.string().max(200).optional().describe("Part of the contact's name. Case does not matter."),
      ...pageInput,
    }),
    outputSchema: contractSchema(apiPageSchema(apiContactSchema)),
    run: async ({ context, caller, operations }, input) => await operations.listContactsForApi(context, caller, defined({ limit: input.limit, cursor: input.cursor, phone: input.phone, email: input.email, name: input.name })),
  }),
  tool({
    title: "Get a contact",
    description: "Returns one contact by id.",
    operation: "getContact",
    annotations: readOnly,
    inputSchema: z.object({ contact_id: uuid("contact") }),
    outputSchema: contractSchema(apiContactSchema),
    run: async ({ context, caller, operations }, input) => await operations.getContactForApi(context, caller, input.contact_id),
  }),
  tool({
    title: "Create a contact",
    description: "Adds a contact. Give a phone number or an email, or both. Fails with conflict when a contact already has that phone number; the message includes the existing contact's id.",
    operation: "createContact",
    annotations: creates,
    inputSchema: z.object({
      name: z.string().optional().describe("Full name."),
      phone: z.string().optional().describe("Phone number in E.164 format, for example +14165550134."),
      email: z.string().optional().describe("Email address."),
      locale: z.enum(SUPPORTED_LOCALES).optional().describe("Language for the contact's reminders and confirmations: en, fr, es or sr."),
      timezone: z.string().optional().describe("IANA time zone, for example America/Toronto."),
      address: apiContactAddressInputSchema.optional(),
      idempotency_key: idempotencyKeyInput,
    }),
    outputSchema: contractSchema(apiContactSchema),
    restBody: contactBody,
    run: async ({ context, caller, operations }, input) => await operations.createContactForApi(context, caller, contractBody(apiContactCreateSchema, contactBody(input))),
  }),
  tool({
    title: "Update a contact",
    description: "Changes a contact's details. Send only the fields to change. Set name, email, locale, timezone or address to null to clear them. The phone number can be changed but not cleared.",
    operation: "updateContact",
    annotations: updates,
    inputSchema: z.object({
      contact_id: uuid("contact"),
      name: z.string().nullable().optional().describe("Full name, or null to clear it."),
      phone: z.string().optional().describe("New phone number in E.164 format."),
      email: z.string().nullable().optional().describe("Email address, or null to clear it."),
      locale: z.enum(SUPPORTED_LOCALES).nullable().optional().describe("Language for the contact's reminders and confirmations (en, fr, es or sr), or null to clear it."),
      timezone: z.string().nullable().optional().describe("IANA time zone, or null to clear it."),
      address: apiContactAddressInputSchema.nullable().optional().describe("The postal address, which replaces the whole saved one: fields left out are cleared. null removes it."),
    }),
    outputSchema: contractSchema(apiContactSchema),
    run: async ({ context, caller, operations }, input) => {
      const { contact_id: contactId, ...fields } = input;
      return await operations.updateContactForApi(context, caller, contactId, contractBody(apiContactUpdateSchema, defined(fields)));
    },
  }),
  tool({
    title: "List appointments",
    description: "Lists appointments, most recently booked first. Filter by status (confirmed or cancelled) and by start time to see a day or a week. Times are UTC.",
    operation: "listAppointments",
    annotations: readOnly,
    inputSchema: z.object({
      status: z.enum(["confirmed", "cancelled"]).optional().describe("Only appointments with this status."),
      starts_after: timestampInput("Only appointments starting at or after this time."),
      starts_before: timestampInput("Only appointments starting before this time."),
      contact_id: z.uuid().optional().describe("Only this contact's appointments."),
      ...pageInput,
    }),
    outputSchema: contractSchema(apiPageSchema(apiAppointmentSchema)),
    run: async ({ context, caller, operations }, input) => await operations.listAppointmentsForApi(context, caller, defined({
      limit: input.limit,
      cursor: input.cursor,
      status: input.status,
      startsAfter: input.starts_after ? new Date(input.starts_after) : undefined,
      startsBefore: input.starts_before ? new Date(input.starts_before) : undefined,
      contactId: input.contact_id,
    })),
  }),
  tool({
    title: "Get an appointment",
    description: "Returns one appointment by id.",
    operation: "getAppointment",
    annotations: readOnly,
    inputSchema: z.object({ appointment_id: uuid("appointment") }),
    outputSchema: contractSchema(apiAppointmentSchema),
    run: async ({ context, caller, operations }, input) => await operations.getAppointmentForApi(context, caller, input.appointment_id),
  }),
  tool({
    title: "Check open times",
    description: `Lists open start times for one service, in 30-minute steps within opening hours, checked against staff calendars and existing bookings. Dates are YYYY-MM-DD in the business time zone; the range can span up to ${PUBLIC_API_AVAILABILITY_MAX_DAYS} days. Returned times are UTC, and each starts_at value can be used as is to book or move an appointment.`,
    operation: "getAvailability",
    annotations: readOnly,
    inputSchema: z.object({
      service_id: uuid("service").describe("The service to book."),
      start_date: z.string().describe("First day, YYYY-MM-DD, in the business time zone."),
      end_date: z.string().optional().describe(`Last day, YYYY-MM-DD. Defaults to start_date. At most ${PUBLIC_API_AVAILABILITY_MAX_DAYS} days after start_date, counting both.`),
      staff_id: z.uuid().optional().describe("Only times when this staff member is free."),
    }),
    outputSchema: contractSchema(apiPageSchema(apiAvailabilitySlotSchema)),
    run: async ({ context, caller, operations }, input) => ({ data: await operations.getAvailabilityForApi(context, caller, { serviceId: input.service_id, startDate: input.start_date, endDate: input.end_date, staffId: input.staff_id }), next_cursor: null, has_more: false }),
  }),
  tool({
    title: "Book an appointment",
    description: "Books an appointment at an open start time. Works only when booking_mode is instant; otherwise it fails with booking_requires_confirmation or booking_disabled. Identify the customer with contact_id (a contact that has a phone number) or contact_phone. Fails with slot_unavailable if the time was taken.",
    operation: "createAppointment",
    annotations: creates,
    inputSchema: z.object({
      service_id: uuid("service"),
      starts_at: z.string().describe("An open start time, exactly as the availability list returned it."),
      contact_id: z.uuid().optional().describe("An existing contact that has a phone number. Give contact_id or contact_phone."),
      contact_phone: z.string().optional().describe("Customer phone in E.164 format. A new contact is created if none has this number."),
      contact_name: z.string().optional().describe("Customer name, used when a new contact is created."),
      staff_id: z.uuid().optional().describe("Preferred staff member, if the customer asked for one."),
      sms_consent: z.boolean().optional().describe("True only if the customer agreed to confirmation and reminder texts. Never assume it. Has no effect on LobbyStack Cloud, where only the receptionist collects text consent, on a call."),
      idempotency_key: idempotencyKeyInput,
    }),
    outputSchema: contractSchema(apiAppointmentSchema),
    restBody: bookingBody,
    run: async ({ context, caller, operations }, input) => await operations.createAppointmentForApi(context, caller, contractBody(apiAppointmentCreateSchema, bookingBody(input))),
  }),
  tool({
    title: "Cancel an appointment",
    description: "Cancels an appointment, removes it from the staff calendar and stops its reminders. When the customer agreed to texts, LobbyStack texts them that it's cancelled. Cancelling an appointment that is already cancelled returns it unchanged.",
    operation: "cancelAppointment",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: z.object({ appointment_id: uuid("appointment") }),
    outputSchema: contractSchema(apiAppointmentSchema),
    run: async ({ context, caller, operations }, input) => await operations.cancelAppointmentForApi(context, caller, input.appointment_id),
  }),
  tool({
    title: "Reschedule an appointment",
    description: "Moves an appointment to a new open time for the same service, with the same staff member unless you pass staff_id. Works only when booking_mode is instant. The new time must be an open start time for the appointment's service. Fails with slot_unavailable if the time is taken.",
    operation: "rescheduleAppointment",
    annotations: updates,
    inputSchema: z.object({
      appointment_id: uuid("appointment"),
      starts_at: z.string().describe("An open start time, exactly as the availability list returned it."),
      staff_id: z.uuid().optional().describe("Move the appointment to this active staff member. Defaults to the current one. The new time must be open for that staff member."),
    }),
    outputSchema: contractSchema(apiAppointmentSchema),
    run: async ({ context, caller, operations }, input) => await operations.rescheduleAppointmentForApi(context, caller, input.appointment_id, contractBody(apiAppointmentRescheduleSchema, defined({ starts_at: input.starts_at, staff_id: input.staff_id }))),
  }),
  tool({
    title: "List messages",
    description: "Lists messages the receptionist took for the team, newest first: who called, the callback number or email, urgency, the best time to call back and the message itself. status open means nobody has handled it yet.",
    operation: "listMessages",
    annotations: readOnly,
    inputSchema: z.object({
      status: z.enum(["open", "done"]).optional().describe("Only messages with this status."),
      ...pageInput,
    }),
    outputSchema: contractSchema(apiPageSchema(apiMessageSchema)),
    run: async ({ context, caller, operations }, input) => await operations.listMessagesForApi(context, caller, defined({ limit: input.limit, cursor: input.cursor, status: input.status })),
  }),
  tool({
    title: "Add knowledge",
    description: "Teaches the receptionist something it can use to answer callers. For type faq, send question and answer. For type text, send title and content, for example a policy or a price list. The receptionist reads each entry as a fact about the business.",
    operation: "createKnowledgeEntry",
    annotations: creates,
    inputSchema: z.object({
      type: z.enum(knowledgeTypes).describe("faq for a question and answer, text for anything else."),
      question: z.string().optional().describe("For faq: the question callers ask."),
      answer: z.string().optional().describe("For faq: the answer."),
      title: z.string().optional().describe("For text: a short title."),
      content: z.string().optional().describe("For text: the information itself."),
      idempotency_key: idempotencyKeyInput,
    }),
    outputSchema: contractSchema(apiKnowledgeEntrySchema),
    restBody: knowledgeBody,
    run: async ({ context, caller, operations }, input) => await operations.createKnowledgeEntryForApi(context, caller, contractBody(apiKnowledgeEntryCreateSchema, knowledgeBody(input))),
  }),
];

/** Every business tool: the hand-written ones, then one generated for each other operation that has no opt-out. */
export const mcpTools: McpTool[] = [...handWrittenMcpTools, ...generatedTools(new Set(handWrittenMcpTools.map((entry) => entry.operation)))];

/**
 * The tools a connection reaches: those its scopes cover, and for an OAuth
 * grant approved before the generated tools, only the hand-written ones.
 */
export function toolsForScopes(scopes: readonly ApiKeyScope[], toolsVersion: McpToolsVersion = CURRENT_MCP_TOOLS_VERSION): McpTool[] {
  const available = toolsVersion === MCP_TOOLS_VERSIONS.handWritten ? handWrittenMcpTools : mcpTools;
  return available.filter((entry) => scopes.includes(entry.scope));
}
