import { describe, expect, it } from "vitest";
import { z } from "zod";

import { apiOperations, type ApiOperationId } from "@lobbystack/shared";

import { generatedTool, mcpToolOptOuts } from "./generated-tools";
import { partnerMcpTools } from "./partner-tools";
import { handWrittenToolNames, mcpToolCatalog } from "./tool-catalog";
import { handWrittenMcpTools, mcpTools } from "./tools";

const operationIds = Object.keys(apiOperations) as ApiOperationId[];

describe("MCP tools from the operation registry", () => {
  it("gives every v1 operation a tool or a reason it has none", () => {
    const covered = new Set(mcpTools.map((tool) => tool.operation));
    expect(operationIds.filter((id) => !covered.has(id) && !(id in mcpToolOptOuts))).toEqual([]);
    // An opt-out names an operation that really has no tool.
    expect(operationIds.filter((id) => covered.has(id) && id in mcpToolOptOuts)).toEqual([]);
    for (const id of Object.keys(mcpToolOptOuts)) expect(operationIds).toContain(id);
  });

  // A client shows each parameter's description to the model choosing values; an undescribed one leaves it guessing.
  it("describes every input property of every generated tool", () => {
    const undescribed: string[] = [];
    const handWritten = new Set(handWrittenMcpTools.map((tool) => tool.name));
    for (const tool of mcpTools.filter((candidate) => !handWritten.has(candidate.name))) {
      const schema = z.toJSONSchema(tool.inputSchema, { io: "input" }) as { properties?: Record<string, { description?: string }> };
      for (const [name, property] of Object.entries(schema.properties ?? {})) if (!property.description?.trim()) undescribed.push(`${tool.name}.${name}`);
    }
    expect(undescribed).toEqual([]);
  });

  it("keeps the names MCP clients already use", () => {
    expect(handWrittenMcpTools.map((tool) => tool.name).sort()).toEqual([
      "add_knowledge", "book_appointment", "cancel_appointment", "check_availability", "create_contact", "get_appointment", "get_business", "get_call", "get_contact",
      "list_appointments", "list_calls", "list_messages", "list_services", "list_staff", "reschedule_appointment", "search_contacts", "update_business_hours", "update_contact",
    ]);
  });

  it("names each tool once, apart from the partner tools a partner connection also gets", () => {
    const names = mcpTools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    const partner = new Set(partnerMcpTools.map((tool) => tool.name));
    expect(names.filter((name) => partner.has(name))).toEqual([]);
  });

  it("takes each operation's scope, path values, query parameters and body fields", () => {
    for (const tool of mcpTools) expect(tool.scope).toBe(apiOperations[tool.operation].scope);
    const source = generatedTool("listKnowledgeSources");
    expect(Object.keys(source.inputSchema.shape)).toEqual(["limit", "cursor", "type", "status", "parent_id"]);
    expect(source.inputSchema.safeParse({ parent_id: "not-an-id" }).success).toBe(false);
    const answer = generatedTool("answerKnowledgeQuestion");
    expect(Object.keys(answer.inputSchema.shape)).toEqual(["question_id", "answer"]);
    expect(answer.inputSchema.safeParse({ question_id: "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d" }).success).toBe(false);
    expect(Object.keys(generatedTool("createRule").inputSchema.shape)).toContain("idempotency_key");
  });

  it("marks reads read-only and deletes destructive, and offers the new knowledge and message operations", () => {
    expect(generatedTool("searchKnowledge")).toMatchObject({ name: "search_knowledge", scope: "knowledge:read", annotations: { readOnlyHint: true } });
    expect(generatedTool("deleteRule").annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    // An update changes what's there without destroying anything.
    expect(generatedTool("updateRule").annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(generatedTool("getCallRecording")).toMatchObject({ name: "get_call_recording", scope: "calls:read", annotations: { readOnlyHint: true } });
    expect(generatedTool("completeMessage")).toMatchObject({ name: "mark_message_done", scope: "messages:write" });
    for (const id of ["listKnowledgeQuestions", "answerKnowledgeQuestion", "dismissKnowledgeQuestion"] as const) expect(mcpTools.map((tool) => tool.operation)).toContain(id);
  });

  it("lists the same tools in the catalog the marketing page reads", () => {
    const key = (tool: { name: string; scope: string; operation: string }) => `${tool.operation} ${tool.name} ${tool.scope}`;
    expect(mcpToolCatalog.map(key).sort()).toEqual(mcpTools.map(key).sort());
    expect(Object.fromEntries(handWrittenMcpTools.map((tool) => [tool.operation, tool.name]))).toEqual(handWrittenToolNames);
  });
});
