import { describe, expect, it, vi } from "vitest";

import { jobEnvelopeSchema, jobQueues, jobTypes } from "@lobbystack/contracts";

import { createQueue, enqueueJob, createRedisConnection, createWorkerOptions, isKnownJobType, jobEnvelopeSchema as reexportedEnvelopeSchema, jobQueues as reexportedQueues, jobTypes as reexportedTypes, queueForJobType } from "./index";

const UUID_V5_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function createQueueStub(name = "default") {
  const add = vi.fn(async (_name: string, _data: unknown, options: { jobId: string }) => ({ id: options.jobId }));
  return { queue: { name, add } as never, add };
}

describe("job queue contracts", () => {
  it("re-exports the contract enums without redefining them", () => {
    expect(reexportedEnvelopeSchema).toBe(jobEnvelopeSchema);
    expect(reexportedQueues).toBe(jobQueues);
    expect(reexportedTypes).toBe(jobTypes);
  });

  it("routes every known job type to a declared queue", () => {
    expect(Object.keys(queueForJobType).sort()).toEqual([...jobTypes].sort());
    for (const type of jobTypes) {
      const queue = queueForJobType[type];
      expect(jobQueues).toContain(queue);
    }
    // A slow customer endpoint must not take slots from bookings and reminders.
    expect(queueForJobType["webhook.deliver"]).toBe("webhooks");
  });

  it("recognizes only declared job types", () => {
    expect(isKnownJobType("email.send")).toBe(true);
    expect(isKnownJobType("not.a.job")).toBe(false);
  });

  it("uses queue-aware worker concurrency without opening a connection", () => {
    for (const [queue, expected] of [["bulk", 2], ["default", 8], ["critical", 8], ["maintenance", 8], ["webhooks", 8]] as const) {
      const options = createWorkerOptions(queue, { prefix: "test-prefix" });
      expect(options.concurrency).toBe(expected);
      expect(options.prefix).toBe("test-prefix");
      (options.connection as unknown as { disconnect: () => void }).disconnect();
    }
  });

  it("keeps BullMQ connections on RESP2 with unlimited command retries", () => {
    const connection = createRedisConnection({ prefix: "test-prefix" });
    expect(connection.options).toMatchObject({ protocol: 2, maxRetriesPerRequest: null, connectionName: "test-prefix:client" });
    connection.disconnect();
  });

  it("shares a caller-supplied Redis connection across queues and uses bounded retention defaults", async () => {
    const shared = createRedisConnection({ prefix: "test-prefix" });
    const critical = createQueue("critical", { prefix: "test-prefix", connection: shared });
    const bulk = createQueue("bulk", { prefix: "test-prefix", connection: shared });
    expect(critical.opts.connection).toBe(shared);
    expect(bulk.opts.connection).toBe(shared);
    expect(critical.defaultJobOptions.removeOnComplete).toEqual({ age: 3_600, count: 200 });
    expect(critical.defaultJobOptions.removeOnFail).toEqual({ age: 604_800, count: 1000 });
    await critical.close();
    await bulk.close();
    shared.disconnect();
  });
});

describe("enqueueJob job ids", () => {
  it("derives a stable UUID job id from the type and idempotency key", async () => {
    const first = createQueueStub();
    const second = createQueueStub();

    const idA = await enqueueJob(first.queue, { type: "email.send", payload: { to: "a@example.com" }, idempotencyKey: "opaque-key" });
    const idB = await enqueueJob(second.queue, { type: "email.send", payload: { to: "b@example.com" }, idempotencyKey: "opaque-key" });

    expect(idA).toMatch(UUID_V5_PATTERN);
    expect(idA).toBe(idB);
    // The id depends on the type too, not just the key.
    const idC = await enqueueJob(first.queue, { type: "sms.send", payload: {}, idempotencyKey: "opaque-key" });
    expect(idC).not.toBe(idA);
  });

  it("sends a validated envelope and options to the queue", async () => {
    const { queue, add } = createQueueStub("critical");

    const jobId = await enqueueJob(queue, {
      type: "sms.send",
      businessId: "3f0f8c3e-1f3a-4a9a-8f3e-1f3a4a9a8f3e",
      payload: { notificationId: "notification-1" },
      trace: { traceparent: "00-abc-def-01" },
      idempotencyKey: "dispatch-key",
      delayMs: 60_000,
    });

    expect(add).toHaveBeenCalledTimes(1);
    const [type, envelope, options] = add.mock.calls[0] as unknown as [string, unknown, { jobId: string; delay?: number }];
    expect(type).toBe("sms.send");
    expect(jobEnvelopeSchema.parse(envelope)).toMatchObject({
      jobId,
      type: "sms.send",
      queue: "critical",
      businessId: "3f0f8c3e-1f3a-4a9a-8f3e-1f3a4a9a8f3e",
      idempotencyKey: "dispatch-key",
      scheduled: true,
      trace: { traceparent: "00-abc-def-01" },
    });
    expect(options.jobId).toBe(jobId);
    expect(options).toEqual({ jobId, delay: 60_000 });
  });

  it("returns the retained job's ID when BullMQ deduplicates the enqueue", async () => {
    const { queue, add } = createQueueStub("bulk");
    const input = { type: "knowledge.reembedBusiness", payload: {}, deduplicationId: "repair" } as const;
    const retainedId = await enqueueJob(queue, { ...input, idempotencyKey: "first" });
    add.mockResolvedValueOnce({ id: retainedId });

    expect(await enqueueJob(queue, { ...input, idempotencyKey: "second" })).toBe(retainedId);
    expect(add.mock.calls[1]?.[2]).toMatchObject({ deduplication: { id: "repair" } });
    expect(add.mock.calls[1]?.[2].jobId).not.toBe(retainedId);
  });

  it("defaults the business scope to null and omits delay for immediate jobs", async () => {
    const { queue, add } = createQueueStub();

    await enqueueJob(queue, { type: "email.send", payload: {}, idempotencyKey: "immediate" });

    const [, envelope, options] = add.mock.calls[0] as unknown as [string, unknown, { delay?: number }];
    expect(jobEnvelopeSchema.parse(envelope)).toMatchObject({ businessId: null, scheduled: false });
    expect(options).not.toHaveProperty("delay");
  });

  it("retries usage billing, notifications and webhook deliveries for hours instead of the queue's 15 seconds", async () => {
    const { queue, add } = createQueueStub("critical");

    for (const type of ["billing.syncUsage", "notification.dispatch", "webhook.deliver", "sms.send"] as const) await enqueueJob(queue, { type, payload: {}, idempotencyKey: type });

    const options = add.mock.calls.map((call) => (call as unknown as [string, unknown, Record<string, unknown>])[2]);
    expect(options[0]).toMatchObject({ attempts: 12, backoff: { type: "exponential", delay: 5_000 } });
    expect(options[1]).toMatchObject({ attempts: 12, backoff: { type: "exponential", delay: 5_000 } });
    expect(options[2]).toMatchObject({ attempts: 12, backoff: { type: "exponential", delay: 5_000 } });
    expect(options[3]).not.toHaveProperty("attempts");
  });
});
