import type { ToolAnnotations } from "@modelcontextprotocol/server";
import { z } from "zod";

import { apiComponentSchemas, apiOperations, apiPageSchema, type ApiOperation, type ApiOperationId } from "@lobbystack/shared";

import { contractSchema } from "./contract-schema";
import type { McpTool, McpToolRun } from "./tools";

// The MCP tools generated from the v1 operation registry, as the CLI's
// commands are. Each takes the operation's path values, query parameters and
// body fields as its input, and runs the same function the REST route runs,
// with the connection's caller. An operation either has a tool, hand-written
// in tools.ts or generated here, or a reason it has none in mcpToolOptOuts.

/** What a generated tool changes from what the registry gives it. */
export type McpToolOverride = { name?: string; title?: string; description?: string; annotations?: Partial<ToolAnnotations>; inputDescriptions?: Record<string, string> };

const readOnly: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const creates: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const updates: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const deletes: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

/** A read is read-only, a delete destructive, a PATCH an update; a POST creates unless its override says otherwise. */
function defaultAnnotations(operation: ApiOperation): ToolAnnotations {
  if (operation.method === "GET") return readOnly;
  if (operation.method === "DELETE") return deletes;
  if (operation.method === "PATCH") return updates;
  return creates;
}

// Descriptions say what a tool takes and returns, never what to call next: the server instructions carry the workflows.
export const mcpToolOverrides: Partial<Record<ApiOperationId, McpToolOverride>> = {
  getReceptionist: { description: "Returns the default agent's greeting, business description, transfer settings, and booking behavior." },
  listAgents: { description: "Lists the business's active agents, default agent first and then oldest first." },
  getAgent: { description: "Returns one active agent's configuration by id." },
  updateReceptionist: { description: "Updates the default agent's settings. Fields left out stay unchanged." },
  listRules: { description: "Lists every rule for the business in evaluation order, active and inactive." },
  createRule: { description: "Adds an instruction rule at the end of the business's rule list (up to 100 rules)." },
  updateRule: { description: "Updates a rule's fields. Fields left out stay unchanged." },
  deleteRule: { description: "Deletes one rule from the business by id." },
  reorderRules: { description: "Sets the evaluation order of the business's rules by sending every rule id once in the desired order.", annotations: updates },
  getOnboarding: { description: "Returns the business's onboarding checklist and remaining required setup steps." },
  updateOnboarding: { description: "Marks onboarding setup steps as skipped or brings skipped steps back." },
  completeOnboarding: { description: "Marks onboarding complete for the business once required steps are satisfied.", annotations: { idempotentHint: true } },
  listWidgetKeys: { description: "Lists the business's website chat widget keys, newest first, without revealing secret values." },
  createWidgetKey: { description: "Creates a website chat widget key and returns the embed script tag and one-time key." },
  updateWidgetKey: { description: "Updates a website chat widget key's settings. Fields left out stay unchanged." },
  createCalendarConnectLink: { description: "Returns an expiring OAuth link for an owner or admin to connect a Google Calendar account." },
  createCalcomConnectLink: { description: "Returns an expiring OAuth link for an owner or admin to connect a Cal.com account." },
  createCalendlyConnectLink: { description: "Returns an expiring OAuth link for an owner or admin to connect a paid Calendly account." },
  listCalendarConnections: { description: "Lists connected calendar accounts for the business and its employees, oldest first." },
  listAccountCalendars: { description: "Lists the calendars or event types available on a connected calendar account." },
  updateCalendarConnection: {
    description: "Assigns which writable calendar or employee a connected calendar account uses.",
    inputDescriptions: {
      calendar_id: "A writable calendar id on this connection. Picking another one re-reads the calendar, so the staff it covers can't be booked until that finishes.",
      staff_id: "An active staff member id, or null for the business's calendar.",
    },
  },
  deleteCalendarConnection: { description: "Disconnects a calendar account and removes its stored authorization and busy times." },
  getNotificationPreferences: { description: "Returns the email and SMS alert preferences for this business." },
  updateNotificationPreferences: { description: "Updates email and SMS alert preferences for this business. Fields left out stay unchanged." },
  createService: { description: "Adds a bookable service to the business's service catalog." },
  updateService: { description: "Updates a bookable service's fields. Fields left out stay unchanged." },
  deleteService: { description: "Removes a service from the business's catalog so it can no longer be booked." },
  listKnowledgeEntries: { description: "Lists the business's text knowledge entries and FAQs, newest first." },
  getKnowledgeEntry: { description: "Returns one text knowledge entry or FAQ by id." },
  updateKnowledgeEntry: { description: "Updates a knowledge entry's content, tags, priority, or active state." },
  deleteKnowledgeEntry: { description: "Deletes one text knowledge entry or FAQ by id." },
  listKnowledgeSources: { description: "Lists crawled websites, crawled pages, and uploaded document sources, newest first." },
  getKnowledgeSource: { description: "Returns one knowledge source and its extracted text, up to 100,000 characters." },
  updateKnowledgeSource: { description: "Enables or disables a knowledge source without altering its child pages." },
  deleteKnowledgeSource: { description: "Removes a website, page, or document source and its extracted text from the business." },
  expandKnowledgeSource: { description: "Crawls the rest of a sampled website up to the plan's page limit and replaces the initial sample." },
  retryKnowledgeSource: { description: "Re-crawls a website or re-reads an uploaded file and replaces its extracted content." },
  searchKnowledge: { name: "search_knowledge", description: "Returns what the agent would read to answer a question: website and file passages and matching text entries and FAQs, best match first, with each source's title and address.", annotations: readOnly },
  listKnowledgeQuestions: { name: "list_unanswered_questions", description: "Lists the questions callers asked that the agent couldn't answer, most asked first, up to 50." },
  answerKnowledgeQuestion: { name: "answer_unanswered_question", description: "Saves an answer to an unanswered question as a shared FAQ that every agent uses, and takes the question off the list. Returns the FAQ." },
  dismissKnowledgeQuestion: { name: "dismiss_unanswered_question", description: "Takes a question off the unanswered list without answering it.", annotations: { destructiveHint: true } },
  completeMessage: { name: "mark_message_done", description: "Marks a message handled. A message that is done already comes back as it is.", annotations: { idempotentHint: true } },
  getCallRecording: { name: "get_call_recording", description: "Returns a link that downloads a call's recording for the next 5 minutes. A call without a recording fails with not_found." },
  createKnowledgeSource: { name: "add_website", description: "Starts reading a public website the agent can answer from, a sample of its pages at first. Returns the website with its status." },
  cancelKnowledgeSource: { description: "Stops a website crawl or file read that is still processing.", annotations: { destructiveHint: true } },
};

/**
 * The operations with no MCP tool, and why. A test fails when an operation has
 * neither a tool nor a line here.
 */
export const mcpToolOptOuts: Partial<Record<ApiOperationId, string>> = {
  getMe: "MCP clients check their connection when they initialize.",
  createBusiness: "Platform keys only; partner connections have create_business.",
  listBusinesses: "Platform keys only; partner connections have list_businesses.",
  createUser: "Platform keys only.",
  getBilling: "Plans and payments stay in the dashboard and the REST API.",
  updateBilling: "Plans and payments stay in the dashboard and the REST API.",
  createCheckout: "Plans and payments stay in the dashboard and the REST API.",
  getCheckout: "Plans and payments stay in the dashboard and the REST API.",
  createExtraNumbersCheckout: "Plans and payments stay in the dashboard and the REST API.",
  getExtraNumbersCheckout: "Plans and payments stay in the dashboard and the REST API.",
  setManagedPlan: "Operator platform keys only.",
  endManagedPlan: "Operator platform keys only.",
  listPhoneNumbers: "Phone numbers cost money and can't be given back; partner connections have their own number tools.",
  searchPhoneNumbers: "Phone numbers cost money and can't be given back; partner connections have their own number tools.",
  createPhoneNumberClaim: "Phone numbers cost money and can't be given back; partner connections have their own number tools.",
  searchExtraPhoneNumbers: "Phone numbers cost money and can't be given back.",
  createExtraPhoneNumberClaim: "Phone numbers cost money and can't be given back.",
  getPhoneNumberClaim: "Phone numbers cost money and can't be given back; partner connections have their own number tools.",
  releasePhoneNumber: "Phone numbers cost money and can't be given back.",
  replacePhoneNumber: "Phone numbers cost money and can't be given back; partner connections have their own number tools.",
  getTeam: "Who can sign in stays with the people who run the business, in the dashboard and the REST API.",
  createTeamInvitation: "Who can sign in stays with the people who run the business, in the dashboard and the REST API.",
  revokeTeamInvitation: "Who can sign in stays with the people who run the business, in the dashboard and the REST API.",
  updateTeamMember: "Who can sign in stays with the people who run the business, in the dashboard and the REST API.",
  removeTeamMember: "Who can sign in stays with the people who run the business, in the dashboard and the REST API.",
  createClaimLink: "Hands the business over; its link must not pass through an assistant's conversation.",
  setContactPasscodes: "Keypad PINs must not pass through an assistant's conversation.",
  generateContactPasscodes: "Keypad PINs must not pass through an assistant's conversation.",
  createKnowledgeUpload: "Uploading a file needs an HTTP PUT of its bytes, which an MCP session can't send.",
  completeKnowledgeUpload: "Uploading a file needs an HTTP PUT of its bytes, which an MCP session can't send.",
  listWebhooks: "A webhook endpoint belongs to the API key that made it.",
  createWebhook: "A webhook endpoint belongs to the API key that made it, and its signing secret must not pass through an assistant's conversation.",
  getWebhook: "A webhook endpoint belongs to the API key that made it.",
  updateWebhook: "A webhook endpoint belongs to the API key that made it.",
  deleteWebhook: "A webhook endpoint belongs to the API key that made it.",
  testWebhook: "A webhook endpoint belongs to the API key that made it.",
  ...Object.fromEntries((Object.keys(apiOperations) as ApiOperationId[]).filter((id) => apiOperations[id].tag === "Partner").map((id) => [id, "A Partner endpoint: partner connections have the partner tools in partner-tools.ts."])),
};

/** "listKnowledgeSources" as "list_knowledge_sources". */
export function toolNameFor(id: ApiOperationId): string {
  return mcpToolOverrides[id]?.name ?? id.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

type Param = NonNullable<ApiOperation["params"]>[number];

/** A path value or query parameter as a tool input, from its JSON Schema in the registry. */
function paramInput(param: Param): z.ZodType {
  const schema = param.schema as { type?: string; format?: string; enum?: string[]; minimum?: number; maximum?: number; maxLength?: number };
  let input: z.ZodType;
  if (param.in === "path" || schema.format === "uuid") input = z.uuid();
  else if (schema.enum) input = z.enum(schema.enum as [string, ...string[]]);
  else if (schema.type === "boolean") input = z.boolean();
  else if (schema.type === "integer") input = z.number().int().min(schema.minimum ?? Number.MIN_SAFE_INTEGER).max(schema.maximum ?? Number.MAX_SAFE_INTEGER);
  else if (schema.format === "date-time") input = z.iso.datetime({ offset: true });
  else if (schema.format === "date") input = z.iso.date();
  else input = schema.maxLength ? z.string().max(schema.maxLength) : z.string();
  input = input.describe(param.description);
  return param.in === "path" || param.required ? input : input.optional();
}

const idempotencyKeyInput = z.string().min(1).max(255).regex(/^[\x21-\x7e]+$/, "Use visible ASCII characters only.").describe("A unique value you choose, such as a UUID. Retrying with the same value within 24 hours returns the first result instead of doing it twice.");

/** Builds the tool for one operation: its input from the registry, and a run that calls the REST route's own function. */
export function generatedTool(id: ApiOperationId): McpTool {
  const operation: ApiOperation = apiOperations[id];
  const override = mcpToolOverrides[id] ?? {};
  const params = operation.params ?? [];
  const shape: Record<string, z.ZodType> = Object.fromEntries(params.map((param) => [param.name, paramInput(param)]));
  const request = operation.request ? (apiComponentSchemas as Record<string, z.ZodType>)[operation.request] : undefined;
  // A body that is one object puts its fields beside the path values; any other shape goes in body.
  const flatBody = request instanceof z.ZodObject && Object.keys(request.shape).every((key) => !(key in shape));
  const bodyKeys = flatBody ? Object.keys((request as z.ZodObject).shape) : [];
  if (flatBody) Object.assign(shape, (request as z.ZodObject).shape);
  else if (request) shape.body = request;
  if (override.inputDescriptions) {
    for (const [key, description] of Object.entries(override.inputDescriptions)) {
      if (shape[key]) shape[key] = shape[key].describe(description);
    }
  }
  if (operation.idempotent) shape.idempotency_key = operation.idempotent === "required" ? idempotencyKeyInput : idempotencyKeyInput.optional();
  const response = (apiComponentSchemas as Record<string, z.ZodType>)[operation.response];
  if (!response) throw new Error(`The v1 registry names no schema ${operation.response} for ${id}.`);

  const bodyOf = (input: Record<string, unknown>): Record<string, unknown> | undefined => {
    if (!request) return undefined;
    if (!flatBody) return (input.body ?? {}) as Record<string, unknown>;
    return Object.fromEntries(bodyKeys.flatMap((key) => (input[key] === undefined ? [] : [[key, input[key]]])));
  };
  const run = async ({ context, caller, scopes }: McpToolRun, input: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const values = Object.fromEntries(params.filter((param) => param.in === "path").map((param) => [param.name, String(input[param.name])]));
    const url = new URL(`https://mcp.invalid/api/v1${operation.path.replace(/\{([a-z_]+)\}/g, (_, name: string) => encodeURIComponent(values[name] ?? ""))}`);
    for (const param of params) if (param.in === "query" && input[param.name] !== undefined) url.searchParams.set(param.name, String(input[param.name]));
    const body = bodyOf(input);
    const restRequest = new Request(url, { method: operation.method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
    // Loaded when a tool runs: the routes reach server-only modules, which the tool list must not.
    const { v1Operations } = await import("../public-api/routes");
    const implementation = (v1Operations as Record<string, ((input: unknown) => Promise<{ body: unknown }>) | undefined>)[id];
    if (!implementation) throw new Error(`No v1 function runs ${id}.`);
    const result = await implementation({ request: restRequest, params: values, context, caller, credential: { kind: "mcp", scopes } });
    const answer = result.body as { data?: unknown };
    // A list answers with its page; anything else with the resource itself.
    return (operation.list ? answer : answer.data) as Record<string, unknown>;
  };

  return {
    name: toolNameFor(id),
    title: override.title ?? operation.summary,
    // The registry's own descriptions are written for REST callers and point at other endpoints, so a tool states only what it does.
    description: override.description ?? `${operation.summary} for the business.`,
    operation: id,
    annotations: { ...defaultAnnotations(operation), ...override.annotations },
    inputSchema: z.object(shape),
    outputSchema: contractSchema(operation.list ? apiPageSchema(response) : response),
    scope: operation.scope!,
    idempotent: Boolean(operation.idempotent),
    ...(operation.idempotent ? { restBody: (input: Record<string, unknown>) => bodyOf(input) ?? {} } : {}),
    run: run as McpTool["run"],
  };
}

/** A tool for every operation that has neither a hand-written tool nor an opt-out. */
export function generatedTools(handWritten: ReadonlySet<ApiOperationId>): McpTool[] {
  return (Object.keys(apiOperations) as ApiOperationId[]).filter((id) => !handWritten.has(id) && !(id in mcpToolOptOuts)).map(generatedTool);
}
