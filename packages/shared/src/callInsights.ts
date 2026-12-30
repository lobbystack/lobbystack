export const CALL_INSIGHT_INTENTS = [
  "book",
  "change_booking",
  "price_question",
  "hours_or_location",
  "problem_or_complaint",
  "sales",
  "other",
] as const;

export type CallInsightIntent = (typeof CALL_INSIGHT_INTENTS)[number];

export const CALL_INSIGHT_SENTIMENTS = [
  "positive",
  "neutral",
  "negative",
] as const;

export type CallInsightSentiment = (typeof CALL_INSIGHT_SENTIMENTS)[number];

export type CallInsights = {
  intent: CallInsightIntent;
  keyFacts: string[];
  nextSteps: string[];
  sentimentStart: CallInsightSentiment;
  sentimentEnd: CallInsightSentiment;
};

export const MAX_CALL_INSIGHT_KEY_FACTS = 5;
export const MAX_CALL_INSIGHT_NEXT_STEPS = 3;
export const MAX_CALL_INSIGHT_ITEM_LENGTH = 160;

const intentSet = new Set<string>(CALL_INSIGHT_INTENTS);
const sentimentSet = new Set<string>(CALL_INSIGHT_SENTIMENTS);

function normalizeList(value: unknown, maxItems: number): string[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const normalized = entry.replace(/\s+/g, " ").trim();
    if (!normalized) continue;
    const bounded = normalized.length > MAX_CALL_INSIGHT_ITEM_LENGTH
      ? `${normalized.slice(0, MAX_CALL_INSIGHT_ITEM_LENGTH - 3).trimEnd()}...`
      : normalized;
    const key = bounded.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(bounded);
    if (items.length >= maxItems) break;
  }
  return items;
}

/** Validates and bounds structured post-call insights from a model or jsonb column. */
export function sanitizeCallInsights(value: unknown): CallInsights | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.intent !== "string" || !intentSet.has(record.intent)) return null;
  if (typeof record.sentimentStart !== "string" || !sentimentSet.has(record.sentimentStart)) return null;
  if (typeof record.sentimentEnd !== "string" || !sentimentSet.has(record.sentimentEnd)) return null;
  const keyFacts = normalizeList(record.keyFacts, MAX_CALL_INSIGHT_KEY_FACTS);
  const nextSteps = normalizeList(record.nextSteps, MAX_CALL_INSIGHT_NEXT_STEPS);
  if (!keyFacts || !nextSteps) return null;
  return {
    intent: record.intent as CallInsightIntent,
    keyFacts,
    nextSteps,
    sentimentStart: record.sentimentStart as CallInsightSentiment,
    sentimentEnd: record.sentimentEnd as CallInsightSentiment,
  };
}
