import { knowledgeLookupResult, rankKnowledgeEntries, type KnowledgeEntry, type KnowledgePassage } from "../../domain/src/knowledgeRanking";

type Evidence = { outcome: "found" | "empty" | "unavailable"; matches: KnowledgePassage[] };

/**
 * A stand-in for the domain's searchAgentKnowledge in tests that mock
 * @lobbystack/domain: it calls the mocked passage search as the domain does,
 * and merges with the real ranking code.
 */
export function knowledgeLookupWith(searchKnowledgeEvidence: (context: unknown, input: object) => unknown) {
  return async (context: unknown, input: { businessId: string; query: string; restatements?: readonly string[]; agentId?: string | null; callId?: string; entries: readonly KnowledgeEntry[]; rerank?: boolean }) => {
    const evidence = await Promise.resolve(searchKnowledgeEvidence(context, { businessId: input.businessId, query: input.query, restatements: input.restatements ?? [], limit: 6, agentId: input.agentId ?? null, ...(input.callId ? { callId: input.callId } : {}), ...(input.rerank !== undefined ? { rerank: input.rerank } : {}) })).catch(() => null);
    return knowledgeLookupResult((evidence as Evidence | undefined) ?? null, rankKnowledgeEntries(input.entries, [input.query, ...(input.restatements ?? [])], []));
  };
}
