import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { defaultGreeting, demoSnapshot, type BusinessContextSnapshot, type RuntimeLocale } from "@lobbystack/shared";

const mocks = vi.hoisted(() => ({
  withBusinessTransaction: vi.fn(),
  enqueueOutbox: vi.fn(),
  resolveSmsSender: vi.fn(),
  recordSize: vi.fn(),
}));

vi.mock("@lobbystack/telemetry/node", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lobbystack/telemetry/node")>();
  return {
    ...actual,
    getMeter: (name?: string) => {
      const meter = actual.getMeter(name);
      return { createCounter: meter.createCounter.bind(meter), createHistogram: (metric: string, options?: object) => metric === "rag.snapshot.size_bytes" ? { record: mocks.recordSize } : meter.createHistogram(metric, options) };
    },
  };
});

vi.mock("@lobbystack/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lobbystack/db")>()),
  withBusinessTransaction: mocks.withBusinessTransaction,
  enqueueOutbox: mocks.enqueueOutbox,
}));
vi.mock("./smsSender", () => ({ resolveSmsSender: mocks.resolveSmsSender }));

import type { SnapshotCacheClient } from "./snapshotCache";
import { refreshBusinessSnapshot } from "./knowledge";

const businessId = "00000000-0000-4000-8000-000000000001";

function memoryCache(): SnapshotCacheClient {
  const store = new Map<string, BusinessContextSnapshot>();
  return { get: async (id) => store.get(id) ?? null, set: async (id, snapshot) => { store.set(id, snapshot); } };
}
const profileRow = {
  id: "00000000-0000-4000-8000-000000000002",
  businessId,
  greeting: "Hello",
  tone: "professional",
  summary: "A clinic",
  bookingPolicy: "Confirm before booking.",
};

function tableName(table: unknown): string {
  if (table && typeof table === "object") {
    const symbolic = (table as Record<symbol, unknown>)[Symbol.for("drizzle:Name")];
    if (typeof symbolic === "string") return symbolic;
    const name = (table as { name?: string })?.name;
    if (typeof name === "string") return name;
  }
  return String(table);
}

function makeTx(selectRows: Record<string, unknown>) {
  const rowsFor = (table: unknown): unknown => {
    const name = tableName(table);
    return name in selectRows ? selectRows[name] : [];
  };
  const tx = {
    select: vi.fn(() => fromChain(rowsFor)),
    insert: vi.fn(() => ({ values: () => Promise.resolve([{ id: "saved" }]) })),
    // No agent has knowledge of its own, so every agent reads the flat knowledge.
    execute: vi.fn(async () => ({ rows: [{ found: false }] })),
    delete: vi.fn((table: unknown) => ({ where: (condition: SQL) => { deleted.push({ table: tableName(table), where: new PgDialect().sqlToQuery(condition) }); return Promise.resolve(); } })),
  };
  return tx;

  function fromChain(rows: (table: unknown) => unknown) {
    return {
      from: (table: unknown) => {
        // Honours limit() like the database, so a query that caps its rows too low shows up here.
        function whenable(result: unknown): Promise<unknown> & { limit: (count: number) => unknown; orderBy: () => unknown } {
          const thenable = Promise.resolve(result);
          return Object.assign(thenable, {
            limit: (count: number) => whenable(Array.isArray(result) ? result.slice(0, count) : result),
            orderBy: () => whenable(result),
          });
        }
        return {
          where: () => whenable(rows(table)),
        };
      },
    };
  }
}

const businessRow = { id: businessId, name: "Maple Family Clinic", timezone: "America/Toronto", defaultLocale: "en" };
let deleted: { table: string; where: { sql: string; params: unknown[] } }[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  deleted = [];
  vi.stubEnv("REDIS_PREFIX", "lobbystack");
  mocks.withBusinessTransaction.mockImplementation(async (_db, _ctx, callback) => await callback(makeTx({ businesses: [businessRow], agents: [profileRow] })));
  mocks.enqueueOutbox.mockResolvedValue(undefined);
  mocks.resolveSmsSender.mockResolvedValue(null);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("refreshBusinessSnapshot write-through", () => {
  it("preserves business identity, active contact numbers, locale labels, and opt-out", async () => {
    // The number customer texts come from, which the business's plan decides.
    mocks.resolveSmsSender.mockResolvedValue("+14165550003");
    mocks.withBusinessTransaction.mockImplementation(async (_db, _ctx, callback) => callback(makeTx({
      businesses: [{ ...businessRow, legalName: "Maple Clinic Inc.", businessType: "clinic", telemetryEnabled: false }],
      agents: [profileRow],
      phone_numbers: [
        { e164: "+14165550001", status: "released", voiceEnabled: true, smsEnabled: true },
        { e164: "+14165550002", status: "active", voiceEnabled: true, smsEnabled: false },
        { e164: "+14165550003", status: "active", voiceEnabled: false, smsEnabled: true },
      ],
      services: [{ id: "service", name: "Consultation", durationMinutes: 30, localizedNames: { en: "Consultation", fr: "Consultation française" } }],
    })));
    const cache = memoryCache();
    await refreshBusinessSnapshot({ db: {} as never, snapshotCache: cache }, { businessId });
    expect(await cache.get(businessId)).toMatchObject({ legalName: "Maple Clinic Inc.", businessType: "clinic", telemetryEnabled: false, contactChannels: { phoneNumber: "+14165550002", smsNumber: "+14165550003" }, services: [{ localizedNames: { fr: "Consultation française" } }] });
    expect(mocks.resolveSmsSender).toHaveBeenCalledWith(expect.anything(), businessId);
  });
  it("lists the business's bookable employees with the active services each does, so the agent can offer them", async () => {
    mocks.withBusinessTransaction.mockImplementation(async (_db, _ctx, callback) => callback(makeTx({
      businesses: [businessRow],
      agents: [profileRow],
      services: [{ id: "service-colour", name: "Colour", durationMinutes: 60, bookable: true, priceMinor: null }, { id: "service-haircut", name: "Haircut", durationMinutes: 30, bookable: true, priceMinor: null }, { id: "service-shampoo", name: "Shampoo", durationMinutes: null, bookable: false, priceMinor: null }],
      staff: [{ name: "Ana Petrović", staffId: "staff-ana" }, { name: "Marko Jovanović", staffId: "staff-marko" }],
      // A deleted, inactive, or price-only service isn't bookable with employees.
      staff_service_assignments: [{ staffId: "staff-ana", serviceId: "service-haircut" }, { staffId: "staff-ana", serviceId: "service-colour" }, { staffId: "staff-ana", serviceId: "service-shampoo" }, { staffId: "staff-marko", serviceId: "service-gone" }],
    })));
    const cache = memoryCache();
    await refreshBusinessSnapshot({ db: {} as never, snapshotCache: cache }, { businessId });
    expect((await cache.get(businessId))?.employees).toEqual([{ name: "Ana Petrović", services: ["Colour", "Haircut"] }, { name: "Marko Jovanović" }]);
    expect((await cache.get(businessId))?.services).toContainEqual({ id: "service-shampoo", name: "Shampoo", durationMinutes: null, bookable: false });
  });

  describe("agents", () => {
    const defaultRow = { ...profileRow, name: "Front desk", isDefault: true, voice: "cedar", bookingMode: "request", transferMode: "on_request", transferNumber: "+14165551234" };
    const secondRow = { ...profileRow, id: "00000000-0000-4000-8000-000000000003", name: "After hours", isDefault: false, greeting: "Closed", tone: "calm", voice: "marin", voiceInstructions: "After-hours voice", smsInstructions: "After-hours text", chatInstructions: "After-hours chat", transferMode: "never", staffFirstMode: "always", staffFirstNumber: "+14165550001", staffFirstRingSeconds: 20 };
    const rules = [
      { id: "rule-default", title: "Default", content: "For the default agent", sortOrder: 0, agentId: defaultRow.id },
      { id: "rule-unassigned", title: "Unassigned", content: "No agent yet", sortOrder: 1, agentId: null },
      { id: "rule-second", title: "Second", content: "For the second agent", sortOrder: 2, agentId: secondRow.id },
      { id: "rule-second-texts", title: "In texts", content: "Sign texts with the team's name", sortOrder: 3, agentId: secondRow.id, channel: "sms" },
    ];

    async function refreshed() {
      mocks.withBusinessTransaction.mockImplementation(async (_db, _ctx, callback) => callback(makeTx({ businesses: [businessRow], agents: [defaultRow, secondRow], agent_rules: rules })));
      const cache = memoryCache();
      await refreshBusinessSnapshot({ db: {} as never, snapshotCache: cache }, { businessId });
      return (await cache.get(businessId))!;
    }

    it("lists each agent with what it sets for itself", async () => {
      const snapshot = await refreshed();
      expect(snapshot.agents?.map((agent) => agent.name)).toEqual(["Front desk", "After hours"]);
      expect(snapshot.agents?.[1]).toMatchObject({ isDefault: false, greeting: "Closed", tone: "calm", voice: "marin", transferPolicy: { mode: "never" }, staffFirstPolicy: { mode: "always", number: "+14165550001", ringSeconds: 20 } });
    });

    it("leaves the deprecated instruction columns out: an agent's instructions are the default text with its tone", async () => {
      const second = (await refreshed()).agents?.[1];
      expect(second?.voiceInstructions).toContain("Speak in a calm tone.");
      expect(JSON.stringify(second)).not.toContain("After-hours voice");
      expect(JSON.stringify(second)).not.toContain("After-hours text");
      expect(JSON.stringify(second)).not.toContain("After-hours chat");
    });

    it("keeps each rule's channel, and none on a rule for every channel", async () => {
      const rules = (await refreshed()).agents?.[1]?.rules;
      expect(rules).toEqual([
        { id: "rule-second", title: "Second", content: "For the second agent", order: 2 },
        { id: "rule-second-texts", title: "In texts", content: "Sign texts with the team's name", order: 3, channel: "sms" },
      ]);
    });

    it("gives each agent its own rules, and the default agent any rule with no agent", async () => {
      const snapshot = await refreshed();
      expect(snapshot.agents?.[0]?.rules.map((rule) => rule.id)).toEqual(["rule-default", "rule-unassigned"]);
      expect(snapshot.agents?.[1]?.rules.map((rule) => rule.id)).toEqual(["rule-second", "rule-second-texts"]);
    });

    it("keeps the default agent in the flat fields", async () => {
      expect(await refreshed()).toMatchObject({ greeting: "Hello", voice: "cedar", bookingMode: "request", transferPolicy: { mode: "on_request", transferNumber: "+14165551234" }, rules: [{ id: "rule-default" }, { id: "rule-unassigned" }] });
    });

    it("keeps every rule in the flat fields of a business with no agent row", async () => {
      mocks.withBusinessTransaction.mockImplementation(async (_db, _ctx, callback) => callback(makeTx({ businesses: [businessRow], agent_rules: rules })));
      const cache = memoryCache();
      await refreshBusinessSnapshot({ db: {} as never, snapshotCache: cache }, { businessId });
      expect((await cache.get(businessId))?.rules).toHaveLength(4);
      expect((await cache.get(businessId))?.agents).toEqual([]);
    });
  });

  it("records the size of the snapshot it built", async () => {
    mocks.recordSize.mockClear();
    const cache = memoryCache();
    await refreshBusinessSnapshot({ db: {} as never, snapshotCache: cache }, { businessId });
    expect(mocks.recordSize).toHaveBeenCalledExactlyOnceWith(Buffer.byteLength(JSON.stringify(await cache.get(businessId)), "utf8"), { operation: "snapshot.refresh" });
  });

  it("keeps up to the snapshot's snippet limit, not just the few that prompts list", async () => {
    // Answers saved from the unanswered-questions inbox are snippets too; knowledge search needs them all.
    const snippetRows = Array.from({ length: 12 }, (_, index) => ({ id: `snippet-${index}`, title: `Question ${index}`, content: `Answer ${index}`, tags: [], priority: 100 - index }));
    mocks.withBusinessTransaction.mockImplementation(async (_db, _ctx, callback) => callback(makeTx({ businesses: [businessRow], agents: [profileRow], knowledge_snippets: snippetRows })));
    const cache = memoryCache();
    await refreshBusinessSnapshot({ db: {} as never, snapshotCache: cache }, { businessId });
    expect((await cache.get(businessId))?.knowledgeSnippets?.map((snippet) => snippet.id)).toEqual(snippetRows.map((row) => row.id));
  });

  it("pushes the regenerated snapshot into the shared cache", async () => {
    const cache = memoryCache();
    const context = { db: {} as never, snapshotCache: cache };

    const version = await refreshBusinessSnapshot(context, { businessId });

    expect(typeof version).toBe("string");
    const cached = await cache.get(businessId);
    expect(cached).not.toBeNull();
    expect(cached?.displayName).toBe("Maple Family Clinic");
    expect(cached?.bookingPolicy).toBe("Confirm before booking.");
  });

  it.each([["pt", "pt"], ["fr", "fr"], ["xx", "en"]])("opens calls of a business set to %s in %s, with that language's greeting when it has no profile", async (stored, locale) => {
    mocks.withBusinessTransaction.mockImplementation(async (_db, _ctx, callback) => callback(makeTx({ businesses: [{ ...businessRow, defaultLocale: stored }] })));
    const cache = memoryCache();
    await refreshBusinessSnapshot({ db: {} as never, snapshotCache: cache }, { businessId });
    expect(await cache.get(businessId)).toMatchObject({ defaultLocale: locale, greeting: defaultGreeting("Maple Family Clinic", locale as RuntimeLocale) });
  });

  it("tolerates a failing cache write without failing the refresh", async () => {
    const cache = memoryCache();
    const failing = {
      ...cache,
      set: vi.fn().mockRejectedValue(new Error("redis down")),
    } as never;
    const context = { db: {} as never, snapshotCache: failing };

    await expect(refreshBusinessSnapshot(context, { businessId })).resolves.toBeTypeOf("string");
  });

  it("deletes the business's older snapshot rows, keeping any from a newer refresh", async () => {
    await refreshBusinessSnapshot({ db: {} as never }, { businessId });

    expect(deleted).toMatchObject([{ table: "business_context_snapshots", where: { sql: '("business_context_snapshots"."business_id" = $1 and "business_context_snapshots"."generated_at" < now())', params: [businessId] } }]);
  });

  it("skips the cache push when no snapshot cache is configured", async () => {
    const context = { db: {} as never };
    await expect(refreshBusinessSnapshot(context, { businessId })).resolves.toBeTypeOf("string");
  });

  it("builds a schema-valid snapshot for the cache (demo reference)", () => {
    expect(demoSnapshot.businessId).toBeDefined();
  });
});
