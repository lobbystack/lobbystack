import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { apiOperations, type ApiOperationId } from "@lobbystack/shared";
import { describe, expect, it } from "vitest";

import { login, logout, profiles, whoami } from "./account";
import { groups } from "./commands";
import { exitCodes } from "./errors";
import { BUSINESS, fakeApi, runCli, tempDir } from "./testing";

const ruleId = "7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e";
const otherId = "0b7c1d2e-3f40-4a51-8b62-7c83d94ea5b6";

describe("one command per endpoint", () => {
  it("gives every v1 operation a command", () => {
    const covered = new Set<ApiOperationId>([login, logout, whoami, profiles, ...Object.values(groups).flatMap((group) => Object.values(group.commands))].flatMap((command) => command.operations ?? []));
    expect((Object.keys(apiOperations) as ApiOperationId[]).filter((id) => !covered.has(id))).toEqual([]);
  });

  it("searches knowledge, answers a question, marks a message done and lists a website's pages", async () => {
    const api = fakeApi({
      "POST /api/v1/knowledge/search": { body: { data: [{ source_id: otherId, title: "Pricing", url: "https://example.com/pricing", content: "$49" }], next_cursor: null, has_more: false } },
      [`POST /api/v1/knowledge/questions/${ruleId}/answer`]: { status: 201, body: { data: { id: otherId, type: "faq" } } },
      [`POST /api/v1/messages/${ruleId}/done`]: { body: { data: { id: ruleId, status: "done" } } },
      "GET /api/v1/knowledge/sources": { body: { data: [], next_cursor: null, has_more: false } },
    });
    expect((await runCli(["knowledge", "search", "How much is Starter?"], { fetch: api.fetch })).code).toBe(exitCodes.ok);
    expect(api.sent[0]).toMatchObject({ method: "POST", path: "/api/v1/knowledge/search", body: { query: "How much is Starter?" } });
    await runCli(["knowledge", "answer", ruleId, "Yes, behind the building."], { fetch: api.fetch });
    expect(api.sent[1]).toMatchObject({ method: "POST", path: `/api/v1/knowledge/questions/${ruleId}/answer`, body: { answer: "Yes, behind the building." } });
    await runCli(["messages", "done", ruleId], { fetch: api.fetch });
    expect(api.sent[2]).toMatchObject({ method: "POST", path: `/api/v1/messages/${ruleId}/done` });
    await runCli(["knowledge", "sources", "--parent-id", otherId], { fetch: api.fetch });
    expect(api.sent[3]!.path).toBe("/api/v1/knowledge/sources");
    expect(api.sent[3]!.query).toMatchObject({ parent_id: otherId });
  });

  it("sends path values, flags and positionals where the operation takes them", async () => {
    const api = fakeApi({ [`PATCH /api/v1/rules/${ruleId}`]: { body: { data: { id: ruleId, title: "Hours", content: "x", active: false } } } });
    expect((await runCli(["rules", "update", ruleId, "--title", "Hours", "--no-active"], { fetch: api.fetch })).code).toBe(exitCodes.ok);
    expect(api.sent[0]).toMatchObject({ method: "PATCH", path: `/api/v1/rules/${ruleId}`, body: { title: "Hours", active: false }, headers: { "LobbyStack-Business": BUSINESS } });

    const services = fakeApi({ "POST /api/v1/services": { status: 201, body: { data: { id: otherId, name: "Cut" } } } });
    await runCli(["services", "add", "Cut", "--duration-minutes", "30", "--staff-ids", `${ruleId},${otherId}`], { fetch: services.fetch });
    expect(services.sent[0]!.body).toEqual({ name: "Cut", duration_minutes: 30, staff_ids: [ruleId, otherId] });

    const reorder = fakeApi({ "POST /api/v1/rules/reorder": { body: { data: [], next_cursor: null, has_more: false } } });
    await runCli(["rules", "reorder", ruleId, otherId], { fetch: reorder.fetch });
    expect(reorder.sent[0]!.body).toEqual({ rule_ids: [ruleId, otherId] });

    const faq = fakeApi({ "POST /api/v1/knowledge": { status: 201, body: { data: { id: otherId } } } });
    await runCli(["knowledge", "add-faq", "--question", "Parking?", "--answer", "Out back."], { fetch: faq.fetch });
    expect(faq.sent[0]!.body).toEqual({ type: "faq", question: "Parking?", answer: "Out back." });

    const cap = fakeApi({ "PATCH /api/v1/billing": { body: { data: { plan: "starter" } } } });
    await runCli(["billing", "cap", "null"], { fetch: cap.fetch });
    expect(cap.sent[0]!.body).toEqual({ spending_cap_cents: null });
  });

  describe("yes-or-no flags", () => {
    const updated = { body: { data: { id: ruleId, name: "Cut" } } };
    const update = async (...flags: string[]) => {
      const api = fakeApi({ [`PATCH /api/v1/services/${ruleId}`]: updated });
      const result = await runCli(["services", "update", ruleId, ...flags], { fetch: api.fetch });
      return { ...result, body: api.sent[0]?.body };
    };

    it("takes true or false after the flag, in any case, or with =", async () => {
      expect(await update("--active", "false")).toMatchObject({ code: exitCodes.ok, body: { active: false } });
      expect(await update("--active", "true")).toMatchObject({ code: exitCodes.ok, body: { active: true } });
      expect(await update("--active=false")).toMatchObject({ code: exitCodes.ok, body: { active: false } });
      expect(await update("--active=true")).toMatchObject({ code: exitCodes.ok, body: { active: true } });
      expect(await update("--active", "FALSE")).toMatchObject({ code: exitCodes.ok, body: { active: false } });
      expect(await update("--active=True")).toMatchObject({ code: exitCodes.ok, body: { active: true } });
    });

    it("keeps --no- and a bare flag working", async () => {
      expect(await update("--no-active")).toMatchObject({ code: exitCodes.ok, body: { active: false } });
      expect(await update("--active")).toMatchObject({ code: exitCodes.ok, body: { active: true } });
      expect(await update("--active", "false", "--name", "Trim")).toMatchObject({ code: exitCodes.ok, body: { active: false, name: "Trim" } });
    });

    it("refuses any value but true or false, as before", async () => {
      expect(await update("--active", "no")).toMatchObject({ code: exitCodes.invalid, err: expect.stringContaining("Too many arguments: no"), body: undefined });
      expect(await update("--active=no")).toMatchObject({ code: exitCodes.invalid, body: undefined });
      expect(await update("--no-active=false")).toMatchObject({ code: exitCodes.invalid, body: undefined });
    });

    it("takes true or false for query flags too", async () => {
      const api = fakeApi({ "GET /api/v1/services": { body: { data: [], next_cursor: null, has_more: false } } });
      await runCli(["services", "list", "--include-inactive", "false"], { fetch: api.fetch });
      await runCli(["services", "list", "--include-inactive=TRUE"], { fetch: api.fetch });
      expect(api.sent.map((request) => request.query)).toEqual([{ include_inactive: "false" }, { include_inactive: "true" }]);
    });

    it("leaves a true or false the command needs as its argument", async () => {
      const add = async (...args: string[]) => {
        const api = fakeApi({ "POST /api/v1/services": { status: 201, body: { data: { id: otherId } } } });
        const result = await runCli(["services", "add", "--duration-minutes", "30", ...args], { fetch: api.fetch });
        return { ...result, body: api.sent[0]?.body };
      };
      // The name is missing without it, so "false" is the name, as it always was.
      expect(await add("--active", "false")).toMatchObject({ code: exitCodes.ok, body: { name: "false", active: true } });
      expect(await add("Cut", "--active", "false")).toMatchObject({ code: exitCodes.ok, body: { name: "Cut", active: false } });
      expect(await add("--active", "false", "Cut")).toMatchObject({ code: exitCodes.ok, body: { name: "Cut", active: false } });
      expect(await add("--active", "--", "false")).toMatchObject({ code: exitCodes.ok, body: { name: "false", active: true } });
      // A string flag's value is never a yes-or-no value or an argument.
      expect(await update("--name", "true", "--active", "false")).toMatchObject({ code: exitCodes.ok, body: { name: "true", active: false } });
    });

    it("gives the same rule to commands that aren't one endpoint, and not to the flags every command takes", async () => {
      const api = fakeApi({ "GET /api/v1/contacts": { body: { data: [], next_cursor: null, has_more: false } } });
      expect((await runCli(["contacts", "list", "--all", "true"], { fetch: api.fetch })).code).toBe(exitCodes.ok);
      expect(await runCli(["onboard", "missing.yaml", "--plan", "true"])).toMatchObject({ code: exitCodes.invalid, err: expect.stringContaining("Couldn't read missing.yaml") });
      expect(await runCli(["onboard", "--plan", "true"])).toMatchObject({ code: exitCodes.invalid, err: expect.stringContaining("Couldn't read true") });
      expect(await runCli(["knowledge", "upload", "missing.pdf", "--wait", "false"])).toMatchObject({ code: exitCodes.invalid, err: expect.stringContaining("Couldn't read missing.pdf") });
      expect(await runCli(["services", "list", "--json", "true"])).toMatchObject({ code: exitCodes.invalid, err: expect.stringContaining("Too many arguments: true") });
    });
  });

  it("takes a whole body from --data, flags and files over it", async () => {
    const dir = await tempDir();
    try {
      await writeFile(join(dir.path, "rule.txt"), "Never book after 6 pm.");
      const api = fakeApi({ "POST /api/v1/rules": { status: 201, body: { data: { id: ruleId } } } });
      await runCli(["rules", "add", "--data", "{\"title\":\"A\",\"content\":\"B\",\"active\":true}", "--title", "Evenings", "--content-file", join(dir.path, "rule.txt")], { fetch: api.fetch });
      expect(api.sent[0]!.body).toEqual({ title: "Evenings", content: "Never book after 6 pm.", active: true });
      expect((await runCli(["rules", "add", "--data", "[1]"], { fetch: api.fetch })).code).toBe(exitCodes.invalid);
    } finally {
      await dir.remove();
    }
  });

  it("passes query flags, and --all follows next_cursor through every page", async () => {
    const services = fakeApi({ "GET /api/v1/services": { body: { data: [], next_cursor: null, has_more: false } } });
    await runCli(["services", "list", "--include-inactive"], { fetch: services.fetch });
    expect(services.sent[0]!.query).toEqual({ include_inactive: "true" });

    const pages = fakeApi({ "GET /api/v1/contacts": [
      { body: { data: [{ id: ruleId, name: "Sam" }], next_cursor: "page-2", has_more: true } },
      { body: { data: [{ id: otherId, name: "Ana" }], next_cursor: null, has_more: false } },
    ] });
    const all = await runCli(["contacts", "list", "--name", "a", "--limit", "1", "--all", "--json"], { fetch: pages.fetch });
    expect(JSON.parse(all.out)).toEqual({ data: [{ id: ruleId, name: "Sam" }, { id: otherId, name: "Ana" }], next_cursor: null, has_more: false });
    expect(pages.sent.map((request) => request.query)).toEqual([{ name: "a", limit: "1" }, { name: "a", limit: "1", cursor: "page-2" }]);

    const one = fakeApi({ "GET /api/v1/contacts": { body: { data: [{ id: ruleId, name: "Sam" }], next_cursor: "page-2", has_more: true } } });
    const page = await runCli(["contacts", "list"], { fetch: one.fetch });
    expect(page.out).toMatch(/NAME[\s\S]*Sam/);
    expect(page.out).toContain("More with --cursor page-2, or --all.");
  });

  it("makes up an Idempotency-Key where one is required, and offers it for a safe retry when the call fails", async () => {
    const created = fakeApi({ "POST /api/v1/businesses": { status: 201, body: { data: { id: otherId, name: "Acme" } } } });
    await runCli(["business", "create", "Acme", "--timezone", "America/Toronto"], { fetch: created.fetch });
    expect(created.sent[0]!.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.sent[0]!.headers).not.toHaveProperty("LobbyStack-Business");

    const failed = fakeApi({ "POST /api/v1/businesses": { status: 500, body: { error: { code: "internal_error", message: "Something went wrong on our side." } } } });
    const result = await runCli(["business", "create", "Acme", "--timezone", "America/Toronto"], { fetch: failed.fetch });
    expect(result.code).toBe(exitCodes.failed);
    expect(result.err).toContain(`run the same command with --idempotency-key ${failed.sent[0]!.headers["idempotency-key"]}`);

    const given = fakeApi({ "POST /api/v1/businesses": { status: 201, body: { data: { id: otherId } } } });
    await runCli(["business", "create", "Acme", "--timezone", "UTC", "--idempotency-key", "acme-1"], { fetch: given.fetch });
    expect(given.sent[0]!.headers["idempotency-key"]).toBe("acme-1");
  });

  it("runs the Partner endpoints with no business header, from positionals and flags", async () => {
    const release = fakeApi({ [`POST /api/v1/partner/businesses/${otherId}/release`]: { body: { data: { id: otherId, released: true, owner_user_id: ruleId } } } });
    expect((await runCli(["partner", "release", otherId], { fetch: release.fetch })).code).toBe(exitCodes.ok);
    expect(release.sent[0]!.headers).not.toHaveProperty("LobbyStack-Business");

    const invite = fakeApi({ "POST /api/v1/partner/team/invitations": { status: 201, body: { data: { id: otherId, email: "sam@example.com", role: "member" } } } });
    await runCli(["partner-team", "invite", "sam@example.com", "member"], { fetch: invite.fetch });
    expect(invite.sent[0]).toMatchObject({ body: { email: "sam@example.com", role: "member" } });
    expect(invite.sent[0]!.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);

    const overage = fakeApi({ "PATCH /api/v1/partner/billing/overage": { body: { data: { enabled: false, cap_cents: 5000, billed: true } } } });
    await runCli(["payments", "overage", "false", "--cap-cents", "5000"], { fetch: overage.fetch });
    expect(overage.sent[0]!.body).toEqual({ enabled: false, cap_cents: 5000 });

    const demo = fakeApi({ "POST /api/v1/partner/demos": { status: 201, body: { data: { id: otherId, token: "harbor-abc", url: "https://acme.portal.example/demo#t" } } } });
    const made = await runCli(["demos", "create", "Harbor Dental", "https://harbor.example"], { fetch: demo.fetch });
    expect(demo.sent[0]!.body).toEqual({ name: "Harbor Dental", website_url: "https://harbor.example" });
    expect(made.out).toContain("aren't shown again");
  });

  it("waits for a claim with --wait, checking until it's done", async () => {
    const claim = (status: string) => ({ body: { data: { id: otherId, status, phone_number: "+14165550123" } } });
    const api = fakeApi({ "POST /api/v1/phone-numbers/claims": { status: 202, ...claim("pending") }, [`GET /api/v1/phone-numbers/claims/${otherId}`]: [claim("provisioning"), claim("claimed")] });
    const result = await runCli(["numbers", "claim", "offer-token", "--wait", "--json"], { fetch: api.fetch });
    expect(JSON.parse(result.out)).toMatchObject({ status: "claimed" });
    expect(api.sent.map((request) => `${request.method} ${request.path}`)).toEqual(["POST /api/v1/phone-numbers/claims", `GET /api/v1/phone-numbers/claims/${otherId}`, `GET /api/v1/phone-numbers/claims/${otherId}`]);
    expect(api.sent[0]!.body).toEqual({ offer_token: "offer-token" });
  });

  it("exits with 1 when the work it waited on failed, and offers no retry for it", async () => {
    const api = fakeApi({
      "POST /api/v1/phone-numbers/claims": { status: 202, body: { data: { id: otherId, status: "pending" } } },
      [`GET /api/v1/phone-numbers/claims/${otherId}`]: { body: { data: { id: otherId, status: "failed", error: "The carrier no longer offers this number" } } },
    });
    const result = await runCli(["numbers", "claim", "offer-token", "--wait", "--json"], { fetch: api.fetch });
    expect(result.code).toBe(exitCodes.failed);
    expect(JSON.parse(result.out)).toMatchObject({ status: "failed" });
    expect(JSON.parse(result.err)).toEqual({ error: { message: "The claim failed: The carrier no longer offers this number. Search again for another number.", exit_code: exitCodes.failed } });
  });

  it("makes up an Idempotency-Key for every operation that takes one, and shows it to scripts when the call fails", async () => {
    const failed = fakeApi({ "POST /api/v1/services": { status: 503, body: { error: { code: "rate_limit_unavailable", message: "The API is temporarily unavailable. Retry shortly." } } } });
    const result = await runCli(["services", "add", "Cut", "--duration-minutes", "30", "--json"], { fetch: failed.fetch });
    const key = failed.sent[0]!.headers["idempotency-key"];
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(result.err)).toMatchObject({ error: { status: 503, idempotency_key: key, message: expect.stringContaining(`--idempotency-key ${key}`) } });
  });

  it("stops paging when the API repeats a cursor, rather than looping", async () => {
    const api = fakeApi({ "GET /api/v1/contacts": { body: { data: [{ id: ruleId }], next_cursor: "same", has_more: true } } });
    const result = await runCli(["contacts", "list", "--all"], { fetch: api.fetch });
    expect(result).toMatchObject({ code: exitCodes.failed, err: expect.stringContaining("same next_cursor twice") });
    expect(api.sent).toHaveLength(2);
  });

  it("takes a list of objects as JSON, and keeps a body field from turning into a query parameter", async () => {
    const api = fakeApi({ "PATCH /api/v1/business": { body: { data: { id: BUSINESS } } } });
    const monday = JSON.stringify({ day: "monday", open: "09:00", close: "17:00" });
    const tuesday = JSON.stringify([{ day: "tuesday", open: "09:00", close: "12:00" }, { day: "tuesday", open: "13:00", close: "17:00" }]);
    await runCli(["business", "update", "--hours", monday, "--hours", tuesday], { fetch: api.fetch });
    expect(api.sent[0]!.body).toEqual({ hours: [{ day: "monday", open: "09:00", close: "17:00" }, { day: "tuesday", open: "09:00", close: "12:00" }, { day: "tuesday", open: "13:00", close: "17:00" }] });
    const search = fakeApi({ "POST /api/v1/phone-numbers/search": { body: { data: [], next_cursor: null, has_more: false } } });
    await runCli(["numbers", "search", "--limit", "5", "--area-code", "416"], { fetch: search.fetch });
    expect(search.sent[0]).toMatchObject({ body: { limit: 5, area_code: "416" }, query: {} });
  });

  it("explains its arguments and marks required flags in help, with the flags every command takes", async () => {
    const help = (await runCli(["services", "update", "--help"])).out;
    expect(help).toContain("Arguments:\n  <service_id>  The service id.");
    expect(help).toContain("Options for every command:");
    expect((await runCli(["services", "add", "--help"])).out).toMatch(/--duration-minutes <number>\s+How long an appointment for it lasts/);
    expect((await runCli(["rules", "add", "--help"])).out).toMatch(/--title <value>\s+Required\. /);
    expect((await runCli(["onboarding", "skip", "--help"])).out).toContain("none sends an empty list");
  });

  it("explains yes-or-no flags as flags, not as the API's true and false", async () => {
    const update = (await runCli(["services", "update", "--help"])).out;
    expect(update).toMatch(/--active\s+--no-active \(or --active false\) stops the receptionist from offering it without deleting it\.\n/);
    expect(update).toMatch(/--bookable\s+--no-bookable \(or --bookable false\) turns it into a price-only item/);
    expect(update).not.toContain("false stops");
    expect((await runCli(["services", "add", "--help"])).out).toMatch(/--active\s+On by default\. --no-active \(or --active false\) turns it off\.\n/);
    expect((await runCli(["knowledge", "source-update", "--help"])).out).toMatch(/--active\s+Required\. --no-active \(or --active false\) stops/);
    expect((await runCli(["onboarding", "complete", "--help"])).out).toMatch(/--skip-number\s+Finishes a paid plan's onboarding without a phone number\.\n/);
    expect((await runCli(["alerts", "set", "--help"])).out).toMatch(/--sms-enabled\s+Texts can be turned on only while sms\.available is true\. --no-sms-enabled \(or --sms-enabled false\) turns it off\.\n/);
    expect((await runCli(["alerts", "set", "--help"])).out).toMatch(/--email-enabled\s+--no-email-enabled \(or --email-enabled false\) means no alert emails at all/);
    expect((await runCli(["appointments", "book", "--help"])).out).toMatch(/--sms-consent\s+Pass it only if the customer agreed/);
    const list = (await runCli(["services", "list", "--help"])).out;
    expect(list).toMatch(/--include-inactive\s+Also lists services that are turned off\.\n/);
    expect((await runCli(["payments", "stripe", "--help"])).out).toMatch(/--refresh\s+Asks Stripe for the account first\.\n/);
  });

  it("explains missing or extra arguments, and shows what a removal did", async () => {
    expect(await runCli(["rules", "update"])).toMatchObject({ code: exitCodes.invalid, err: expect.stringContaining("Missing <rule_id>.") });
    expect(await runCli(["rules", "remove", ruleId, "extra"])).toMatchObject({ code: exitCodes.invalid, err: expect.stringContaining("Too many arguments: extra") });
    expect(await runCli(["rules", "reorder"])).toMatchObject({ code: exitCodes.invalid, err: expect.stringContaining("Missing <rule_ids>.") });
    expect(await runCli(["rules", "frobnicate"])).toMatchObject({ code: exitCodes.invalid, err: expect.stringContaining("There's no rules frobnicate command.") });
    const api = fakeApi({ [`DELETE /api/v1/rules/${ruleId}`]: { body: { data: { id: ruleId, deleted: true } } } });
    expect(await runCli(["rules", "remove", ruleId], { fetch: api.fetch })).toMatchObject({ code: exitCodes.ok, out: `Deleted ${ruleId}.` });
    expect((await runCli(["rules"])).out).toContain("Put the rules in order");
    expect((await runCli(["services", "add", "--help"])).out).toContain("--duration-minutes <number>");
  });
});
