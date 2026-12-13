import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

import { agents, businesses, closures, staff } from "@lobbystack/db";
import { defaultGreeting } from "@lobbystack/shared";

const mocks = vi.hoisted(() => ({ enqueueOutbox: vi.fn(), tx: undefined as unknown }));
vi.mock("@lobbystack/db", async (original) => ({ ...(await original<typeof import("@lobbystack/db")>()), enqueueOutbox: mocks.enqueueOutbox, withBusinessTransaction: async (_db: unknown, _context: unknown, callback: (tx: unknown) => unknown) => await callback(mocks.tx) }));
vi.mock("../authz", async (original) => ({ ...(await original<typeof import("../authz")>()), requireBusinessAdmin: vi.fn() }));

import { createBusiness, ianaTimeZone, inviteMember, isInvitableEmailAddress, slugAfterRename, slugFromBusinessName, updateBusiness, updateBusinessInTransaction } from "./tenancy";

beforeEach(() => { vi.clearAllMocks(); });

it.each(["", " ", "!!!", "a", "a".repeat(121)])("rejects invalid normalized explicit slug %j as a client error", async slug => {
  await expect(createBusiness({ db: undefined as never }, { userId: "unused", name: "Test", slug, timezone: "UTC", businessType: "test" })).rejects.toMatchObject({ status: 400 });
});

it.each(["a@x.com, b@y.com", "a@x.com;b@y.com", "Ann <a@x.com>", "g:a@x.com", "a@x", "not-an-email"])("rejects invite email %j that is not exactly one address", async email => {
  await expect(inviteMember({ db: undefined as never }, { userId: "unused", businessId: "unused", email, role: "viewer" })).rejects.toMatchObject({ status: 400 });
});

describe("invitations to reserved domains", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(["sam@example.com", "sam@mail.example.org", "sam@clinic.test", "sam@nowhere.invalid"])("refuses %s in production on the cloud", async (email) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DEPLOYMENT_MODE", "cloud");
    expect(isInvitableEmailAddress(email)).toBe(false);
    await expect(inviteMember({ db: undefined as never }, { userId: "unused", businessId: "unused", email, role: "viewer" })).rejects.toMatchObject({ status: 400 });
  });

  it("takes them elsewhere, where tests and development invite them", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DEPLOYMENT_MODE", "self_hosted_standard");
    expect(isInvitableEmailAddress("sam@example.com")).toBe(true);
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("DEPLOYMENT_MODE", "cloud");
    expect(isInvitableEmailAddress("sam@clinic.test")).toBe(true);
  });

  it("takes a real domain in production on the cloud", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DEPLOYMENT_MODE", "cloud");
    expect(isInvitableEmailAddress("sam@maple-clinic.ca")).toBe(true);
    expect(isInvitableEmailAddress("sam@notexample.com")).toBe(true);
  });
});

describe("business timezone", () => {
  function useTransaction(currentZone = "America/Los_Angeles") {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    mocks.tx = {
      select: () => ({ from: () => ({ where: () => ({ for: async () => [{ timezone: currentZone }] }) }) }),
      update: (table: unknown) => ({ set: (values: Record<string, unknown>) => { updates.push({ table, values }); return { where: () => ({ returning: async () => [{ id: "biz-1" }] }) }; } }),
    };
    return { updates, tx: mocks.tx as never };
  }

  it.each(["America/Vancouver", "Asia/Kolkata", "America/Argentina/Buenos_Aires", "America/Port-au-Prince", "UTC"])("accepts the IANA zone %s", zone => {
    expect(ianaTimeZone(zone)).toBe(zone);
  });

  it.each([[" UTC ", "UTC"], ["europe/london", "Europe/London"]])("names %j by its canonical zone", (zone, canonical) => {
    expect(ianaTimeZone(zone)).toBe(canonical);
  });

  it.each(["", "Mars/Olympus_Mons", "Etc/Unknown", "+05:00", "GMT+5:30", "America/Vancouver; drop", "x".repeat(81), 5, null])("rejects %j", zone => {
    expect(ianaTimeZone(zone)).toBeUndefined();
  });

  it("refuses to create a business in a zone that isn't an IANA zone", async () => {
    await expect(createBusiness({ db: undefined as never }, { userId: "unused", name: "Test", timezone: "Eastern", businessType: "test" })).rejects.toMatchObject({ status: 400, code: "invalid_timezone" });
  });

  it.each(["", "   ", "x".repeat(201)])("refuses to rename a business to %j", async (name) => {
    const { tx, updates } = useTransaction();
    await expect(updateBusinessInTransaction(tx, { businessId: "biz-1", name })).rejects.toMatchObject({ status: 400, code: "invalid_name" });
    expect(updates).toEqual([]);
  });

  it("saves the canonical zone for the business and its default staff member, and refreshes the snapshot", async () => {
    const { tx, updates } = useTransaction();
    await updateBusinessInTransaction(tx, { businessId: "biz-1", timezone: " europe/belgrade " });
    expect(updates).toEqual([
      { table: businesses, values: expect.objectContaining({ timezone: "Europe/Belgrade" }) },
      { table: staff, values: expect.objectContaining({ timezone: "Europe/Belgrade" }) },
      { table: closures, values: expect.objectContaining({ startsAt: expect.anything(), endsAt: expect.anything() }) },
    ]);
    expect(mocks.enqueueOutbox).toHaveBeenCalledWith(tx, expect.objectContaining({ topic: "snapshot.refresh", businessId: "biz-1" }));
  });

  // Los Angeles Dec 25 00:00 is read as that wall time and saved as Dec 25 00:00 in Belgrade.
  it("keeps future closures at the local times they were entered when the zone changes", async () => {
    const { tx, updates } = useTransaction("America/Los_Angeles");
    await updateBusinessInTransaction(tx, { businessId: "biz-1", timezone: "Europe/Belgrade" });
    const { values } = updates.find((update) => update.table === closures)!;
    expect(new PgDialect().sqlToQuery(values.startsAt as SQL)).toMatchObject({ sql: `("closures"."starts_at" at time zone $1) at time zone $2`, params: ["America/Los_Angeles", "Europe/Belgrade"] });
    expect(new PgDialect().sqlToQuery(values.endsAt as SQL)).toMatchObject({ sql: `("closures"."ends_at" at time zone $1) at time zone $2`, params: ["America/Los_Angeles", "Europe/Belgrade"] });
  });

  it("puts a default greeting in the new caller language, and keeps one the owner wrote", async () => {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const greetingTx = (greeting: string) => ({
      select: (fields: Record<string, unknown>) => ({ from: () => ({ where: () => "greeting" in fields
        ? { limit: async () => [{ greeting }] }
        : { for: async () => [{ timezone: "America/Toronto", defaultLocale: "en", name: "Clinic" }] } }) }),
      update: (table: unknown) => ({ set: (values: Record<string, unknown>) => { updates.push({ table, values }); return { where: () => ({ returning: async () => [{ id: "biz-1" }] }) }; } }),
    }) as never;
    await updateBusinessInTransaction(greetingTx(defaultGreeting("Clinic", "en")), { businessId: "biz-1", defaultLocale: "es" });
    expect(updates.find((update) => update.table === agents)?.values).toMatchObject({ greeting: defaultGreeting("Clinic", "es") });
    expect(updates.some((update) => update.table === closures)).toBe(false);
    updates.length = 0;
    await updateBusinessInTransaction(greetingTx("Welcome to Clinic, how can we help?"), { businessId: "biz-1", defaultLocale: "es" });
    expect(updates.map((update) => update.table)).toEqual([businesses]);
  });

  it("leaves closures alone when the zone stays the same", async () => {
    const { tx, updates } = useTransaction("Europe/Belgrade");
    await updateBusinessInTransaction(tx, { businessId: "biz-1", timezone: "Europe/Belgrade" });
    expect(updates.map((update) => update.table)).toEqual([businesses, staff]);
  });

  it.each(["Eastern", 5])("refuses the zone %j without saving anything", async (zone) => {
    const { tx, updates } = useTransaction();
    await expect(updateBusinessInTransaction(tx, { businessId: "biz-1", timezone: zone as string })).rejects.toMatchObject({ status: 400, code: "invalid_timezone" });
    expect(updates).toEqual([]);
    expect(mocks.enqueueOutbox).not.toHaveBeenCalled();
  });

  it("refreshes the agent's snapshot when the dashboard updates the business", async () => {
    const { tx } = useTransaction();
    await updateBusiness({ db: undefined as never }, { userId: "operator", businessId: "biz-1", timezone: "Europe/Belgrade" });
    expect(mocks.enqueueOutbox).toHaveBeenCalledWith(tx, expect.objectContaining({ topic: "snapshot.refresh", businessId: "biz-1", payload: { businessId: "biz-1", reason: "business_updated" } }));
  });
});

describe("business summary", () => {
  // A locale change reads the business first, to carry a default greeting over; this one is already in French.
  const tx = { select: () => ({ from: () => ({ where: () => ({ for: async () => [{ timezone: "UTC", defaultLocale: "fr", name: "Oak Clinic" }] }) }) }), update: () => ({ set: () => ({ where: () => ({ returning: async () => [{ id: "biz-1" }] }) }) }) } as never;
  const summaryJobs = () => mocks.enqueueOutbox.mock.calls.filter(([, job]) => job.topic === "business.generateSummary");

  it.each([[{ name: "Oak Clinic" }], [{ defaultLocale: "fr" }]])("refreshes the generated summary after %j", async (fields) => {
    await updateBusinessInTransaction(tx, { businessId: "biz-1", ...fields });
    expect(summaryJobs()).toEqual([[tx, expect.objectContaining({ businessId: "biz-1", payload: { businessId: "biz-1", reason: "business_updated" } })]]);
  });

  it("keeps the summary when neither the name nor the locale changes", async () => {
    await updateBusinessInTransaction(tx, { businessId: "biz-1", websiteUrl: "https://oak.example" });
    expect(summaryJobs()).toEqual([]);
  });
});

describe("business slug", () => {
  it("makes the slug from the name", () => {
    expect(slugFromBusinessName("  GoodFellas Barbershop! ")).toBe("goodfellas-barbershop");
    expect(slugFromBusinessName("Café Müller")).toBe("cafe-muller");
    expect(slugFromBusinessName("!!!")).toBe("business");
  });

  it("follows a rename while the slug is still the one made from the old name", () => {
    expect(slugAfterRename("old-name", "Old Name", "LobbyStack")).toBe("lobbystack");
    expect(slugAfterRename("old-name-3fa9c21b04de", "Old Name", "LobbyStack")).toBe("lobbystack");
  });

  it("keeps a slug someone chose", () => {
    expect(slugAfterRename("my-shop", "Old Name", "LobbyStack")).toBeNull();
    expect(slugAfterRename("old-name-online", "Old Name", "LobbyStack")).toBeNull();
  });

  it("leaves a slug that already follows the new name alone", () => {
    expect(slugAfterRename("lobbystack", "LobbyStack", "LobbyStack!")).toBeNull();
    expect(slugAfterRename("lobbystack-3fa9c21b04de", "LobbyStack", "LobbyStack!")).toBeNull();
  });

  /** isTaken says whether another business holds a slug: the update that sets one fails on the unique index, as Postgres does. */
  function useRename(current: { name: string; slug: string }, isTaken: (slug: string) => boolean = () => false) {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const tx: Record<string, unknown> = {
      execute: async () => ({ rows: [] }),
      select: () => ({ from: () => ({ where: () => Object.assign(Promise.resolve([]), { for: async () => [current] }) }) }),
      update: (table: unknown) => ({ set: (values: Record<string, unknown>) => ({ where: () => ({ returning: async () => {
        if (typeof values.slug === "string" && isTaken(values.slug)) throw Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505", constraint: "businesses_slug_unique" }) });
        updates.push({ table, values });
        return [{ id: "biz-1" }];
      } }) }) }),
    };
    tx.transaction = async (run: (savepoint: unknown) => Promise<unknown>) => await run(tx);
    return { tx: tx as never, updates };
  }

  it("changes the slug together with the name", async () => {
    const { tx, updates } = useRename({ name: "Old Name", slug: "old-name" });
    await updateBusinessInTransaction(tx, { businessId: "biz-1", name: "LobbyStack" });
    expect(updates[0]).toEqual({ table: businesses, values: expect.objectContaining({ name: "LobbyStack", slug: "lobbystack" }) });
  });

  it("keeps the slug when someone chose it", async () => {
    const { tx, updates } = useRename({ name: "Old Name", slug: "my-shop" });
    await updateBusinessInTransaction(tx, { businessId: "biz-1", name: "LobbyStack" });
    expect(updates[0]).toEqual({ table: businesses, values: expect.objectContaining({ name: "LobbyStack" }) });
    expect(updates[0]!.values).not.toHaveProperty("slug");
  });

  it("keeps the slug when the name is saved unchanged", async () => {
    const { tx, updates } = useRename({ name: "LobbyStack", slug: "old-slug" });
    await updateBusinessInTransaction(tx, { businessId: "biz-1", name: "LobbyStack" });
    expect(updates[0]!.values).not.toHaveProperty("slug");
  });

  it("takes a suffixed slug when another business already has the name's", async () => {
    const { tx, updates } = useRename({ name: "GoodFellas Barbershop", slug: "goodfellas-barbershop" }, (slug) => slug === "delux");
    await updateBusinessInTransaction(tx, { businessId: "biz-1", name: "Delux" });
    expect(updates).toHaveLength(1);
    expect(updates[0]!.values).toEqual(expect.objectContaining({ name: "Delux", slug: expect.stringMatching(/^delux-[0-9a-f]{12}$/) }));
  });

  it("refuses a rename with a 409 when every slug it tries is taken", async () => {
    const { tx } = useRename({ name: "Old Name", slug: "old-name" }, () => true);
    await expect(updateBusinessInTransaction(tx, { businessId: "biz-1", name: "Delux" })).rejects.toMatchObject({ status: 409 });
  });

  it("passes on any other database error", async () => {
    const { tx } = useRename({ name: "Old Name", slug: "old-name" });
    (tx as unknown as { update: () => never }).update = () => { throw new Error("connection lost"); };
    await expect(updateBusinessInTransaction(tx, { businessId: "biz-1", name: "Delux" })).rejects.toThrow("connection lost");
  });
});
