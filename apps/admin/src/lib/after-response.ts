import { after } from "next/server";

const pendingFallbackTasks = new Set<Promise<unknown>>();

/** Runs work after the response is sent, or right away outside a Next request (tests, scripts). */
export function runAfterResponse(task: () => Promise<unknown> | unknown): void {
  try {
    after(task);
  } catch {
    const pending = Promise.resolve().then(task).catch(() => undefined);
    pendingFallbackTasks.add(pending);
    void pending.finally(() => pendingFallbackTasks.delete(pending));
  }
}

/** @internal Wait for fallback tasks scheduled outside a Next request (for tests). */
export async function flushAfterResponse(): Promise<void> {
  while (pendingFallbackTasks.size > 0) {
    await Promise.allSettled([...pendingFallbackTasks]);
  }
}
