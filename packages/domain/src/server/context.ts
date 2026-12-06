import type { Database } from "@lobbystack/db";
import type { StripeConnectProvider } from "@lobbystack/providers";

import type { BrandChangePublisher } from "./brands";
import type { SmsCodeCounter } from "./smsCodeLimits";
import type { SnapshotCacheClient } from "./snapshotCache";

export type DomainContext = {
  db: Database;
  embeddings?: { fingerprint?: string; embed(values: string[], onUsage?: (usage: unknown) => Promise<void> | void): Promise<number[][]> };
  /** Orders a written conversation's search candidates by how well each answers the question; see searchAgentKnowledge. */
  reranker?: { readonly name: string; rerank(input: { question: string; candidates: ReadonlyArray<{ title: string; text: string }>; limit: number; signal?: AbortSignal }): Promise<number[]> };
  snapshotCache?: SnapshotCacheClient;
  /** Tells every other process that a brand changed, so they drop their cached copy at once. */
  brandChanges?: BrandChangePublisher;
  /** The deployment's Stripe Connect client, for partners' Stripe accounts and packages. Absent when Stripe Connect isn't set up. */
  stripeConnect?: StripeConnectProvider | null;
  /** Redis counters that cap verification codes; see countSmsCodeSend. */
  smsCodeCounter?: SmsCodeCounter;
};
