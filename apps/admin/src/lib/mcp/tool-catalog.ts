import { apiOperations, type ApiKeyScope, type ApiOperationId } from "@lobbystack/shared";

import { mcpToolOptOuts, toolNameFor } from "./generated-tools";

// The business tools' names and scopes, from the operation registry, without
// the tools' code. The marketing MCP page lists them from here; a test checks
// the list against the tools the server registers.

/** The hand-written tools' names, by the operation each one performs. tools.ts names each tool from here, so this is the only list. */
export const handWrittenToolNames: Partial<Record<ApiOperationId, string>> = {
  getBusiness: "get_business",
  listServices: "list_services",
  listStaff: "list_staff",
  updateBusiness: "update_business_hours",
  listCalls: "list_calls",
  getCall: "get_call",
  listContacts: "search_contacts",
  getContact: "get_contact",
  createContact: "create_contact",
  updateContact: "update_contact",
  listAppointments: "list_appointments",
  getAppointment: "get_appointment",
  getAvailability: "check_availability",
  createAppointment: "book_appointment",
  cancelAppointment: "cancel_appointment",
  rescheduleAppointment: "reschedule_appointment",
  listMessages: "list_messages",
  createKnowledgeEntry: "add_knowledge",
};

export type McpToolSummary = { name: string; scope: ApiKeyScope; operation: ApiOperationId };

/** Every business tool, in the registry's order. */
export const mcpToolCatalog: McpToolSummary[] = (Object.keys(apiOperations) as ApiOperationId[])
  .filter((id) => !(id in mcpToolOptOuts))
  .map((id) => ({ name: handWrittenToolNames[id] ?? toolNameFor(id), scope: apiOperations[id].scope!, operation: id }));
