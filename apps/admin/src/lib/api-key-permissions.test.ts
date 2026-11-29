import { describe, expect, it } from "vitest";

import { allScopes, holdsAll, levelOf, offeredResources, permissionResources, scopesForLevel, withLevel } from "./api-key-permissions";
import { apiKeyScopes, offeredApiKeyScopes, offeredPartnerPlatformKeyScopes, type ApiKeyScope } from "@lobbystack/shared";

const resource = (id: string) => permissionResources.find((candidate) => candidate.id === id)!;

describe("API key permission rows", () => {
  it("covers every scope a key can hold, each in exactly one row", () => {
    const covered = permissionResources.flatMap((row) => [row.read, row.write, row.manage].filter(Boolean));
    expect([...covered].sort()).toEqual([...apiKeyScopes].sort());
  });

  it("offers a Settings key the business rows only, with the levels their scopes allow", () => {
    const rows = offeredResources(offeredApiKeyScopes);
    expect(rows.map((row) => row.id)).toEqual(["business", "calls", "contacts", "appointments", "messages", "knowledge", "phoneNumbers", "webhooks", "billing", "team"]);
    expect(rows.find((row) => row.id === "business")?.levels).toEqual(["none", "read", "write"]);
    expect(rows.find((row) => row.id === "calls")?.levels).toEqual(["none", "read"]);
    expect(rows.find((row) => row.id === "team")?.levels).toEqual(["none", "manage"]);
  });

  it("leaves out a row whose scopes the page doesn't offer, such as partner billing for an admin", () => {
    const offered = offeredPartnerPlatformKeyScopes.filter((scope) => !scope.startsWith("partner.billing"));
    expect(offeredResources(offered).some((row) => row.id === "partnerBilling")).toBe(false);
    expect(offeredResources(offeredPartnerPlatformKeyScopes).find((row) => row.id === "partnerBilling")?.levels).toEqual(["none", "read", "write"]);
  });

  it("turns each level into its scopes, write with read", () => {
    expect(scopesForLevel(resource("contacts"), "none")).toEqual([]);
    expect(scopesForLevel(resource("contacts"), "read")).toEqual(["contacts:read"]);
    expect(scopesForLevel(resource("contacts"), "write")).toEqual(["contacts:read", "contacts:write"]);
    expect(scopesForLevel(resource("webhooks"), "manage")).toEqual(["webhooks:manage"]);
  });

  it("reads a key's level from its highest scope on the row", () => {
    expect(levelOf(resource("contacts"), [])).toBe("none");
    expect(levelOf(resource("contacts"), ["contacts:read"])).toBe("read");
    expect(levelOf(resource("contacts"), ["contacts:write"])).toBe("write");
    expect(levelOf(resource("contacts"), ["contacts:read", "contacts:write"])).toBe("write");
    expect(levelOf(resource("team"), ["team:manage"])).toBe("manage");
  });

  it("changes one row and leaves the other scopes, in the API's order", () => {
    const scopes: ApiKeyScope[] = ["messages:read", "contacts:read", "calls:read"];
    expect(withLevel(scopes, resource("contacts"), "write")).toEqual(["calls:read", "contacts:read", "contacts:write", "messages:read"]);
    expect(withLevel(scopes, resource("contacts"), "none")).toEqual(["calls:read", "messages:read"]);
  });

  it("grants every offered scope for All and keeps those the page doesn't offer", () => {
    expect(allScopes(["partner:read"], offeredApiKeyScopes)).toEqual([...offeredApiKeyScopes, "partner:read"]);
    expect(holdsAll(offeredApiKeyScopes, offeredApiKeyScopes)).toBe(true);
    expect(holdsAll(["calls:read"], offeredApiKeyScopes)).toBe(false);
  });
});
