import { getAppDatabase, getWorkerDatabase } from "./api-helpers";
import { createEmbeddingProvider, createKnowledgeReranker } from "@lobbystack/providers";

import { redisBrandChanges } from "./brand-changes";
import { adminSmsCodeCounter } from "./fixed-window-limit";
import { getAdminSnapshotCache } from "./widget-snapshot-cache";

export function createDomainContext() {
  const embeddings = createEmbeddingProvider();
  const reranker = createKnowledgeReranker();
  return { db: getAppDatabase().db, brandChanges: redisBrandChanges, smsCodeCounter: adminSmsCodeCounter, ...(embeddings ? { embeddings } : {}), ...(reranker ? { reranker } : {}) };
}

export function createWorkerDomainContext() {
  const embeddings = createEmbeddingProvider();
  const reranker = createKnowledgeReranker();
  return { db: getWorkerDatabase().db, snapshotCache: getAdminSnapshotCache(), smsCodeCounter: adminSmsCodeCounter, ...(embeddings ? { embeddings } : {}), ...(reranker ? { reranker } : {}) };
}
