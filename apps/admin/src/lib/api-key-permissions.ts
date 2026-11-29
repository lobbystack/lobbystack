import { apiKeyScopes, type ApiKeyScope } from "@lobbystack/shared";

/** How much of a resource a key may use. Write includes read. */
export type PermissionLevel = "none" | "read" | "write" | "manage";

/**
 * One row of the API key permission picker: a resource and the scope behind
 * each level it offers. A resource has read, read and write, or manage only.
 */
export type PermissionResource = {
  id: string;
  group: "business" | "partner";
  read?: ApiKeyScope;
  write?: ApiKeyScope;
  manage?: ApiKeyScope;
};

/** Every resource a key can be granted, in the order the picker lists them. */
export const permissionResources: readonly PermissionResource[] = [
  { id: "business", group: "business", read: "business:read", write: "business:write" },
  { id: "calls", group: "business", read: "calls:read" },
  { id: "contacts", group: "business", read: "contacts:read", write: "contacts:write" },
  { id: "appointments", group: "business", read: "appointments:read", write: "appointments:write" },
  { id: "messages", group: "business", read: "messages:read", write: "messages:write" },
  { id: "knowledge", group: "business", read: "knowledge:read", write: "knowledge:write" },
  { id: "phoneNumbers", group: "business", manage: "phone_numbers:manage" },
  { id: "webhooks", group: "business", manage: "webhooks:manage" },
  { id: "billing", group: "business", manage: "billing:manage" },
  { id: "team", group: "business", manage: "team:manage" },
  { id: "newBusinesses", group: "partner", manage: "businesses:create" },
  { id: "ownerAccounts", group: "partner", manage: "users:create" },
  { id: "numberPurchases", group: "partner", manage: "phone_numbers:purchase" },
  { id: "partnerAccount", group: "partner", read: "partner:read" },
  { id: "partnerBusinesses", group: "partner", manage: "partner.businesses:write" },
  { id: "demos", group: "partner", manage: "partner.demos:write" },
  { id: "packages", group: "partner", manage: "partner.packages:write" },
  { id: "branding", group: "partner", manage: "partner.branding:write" },
  { id: "templates", group: "partner", manage: "partner.templates:write" },
  { id: "partnerTeam", group: "partner", manage: "partner.team:write" },
  { id: "partnerBilling", group: "partner", read: "partner.billing:read", write: "partner.billing:write" },
];

const levelOrder = ["read", "write", "manage"] as const;

/** The scopes a resource's level grants. Write grants read too. */
export function scopesForLevel(resource: PermissionResource, level: PermissionLevel): ApiKeyScope[] {
  if (level === "none") return [];
  if (level === "write") return resource.write ? [resource.read, resource.write].filter((scope): scope is ApiKeyScope => Boolean(scope)) : [];
  const scope = resource[level];
  return scope ? [scope] : [];
}

/**
 * The resources a page can grant, each with the levels whose scopes it
 * offers, such as an admin's partner console, which leaves out billing.
 */
export function offeredResources(offered: readonly ApiKeyScope[]): Array<PermissionResource & { levels: PermissionLevel[] }> {
  return permissionResources.flatMap((resource) => {
    const levels = levelOrder.filter((level) => {
      const scopes = scopesForLevel(resource, level);
      return scopes.length > 0 && scopes.every((scope) => offered.includes(scope));
    });
    return levels.length ? [{ ...resource, levels: ["none" as const, ...levels] }] : [];
  });
}

/** The level a key holds on a resource: its highest scope there. */
export function levelOf(resource: PermissionResource, scopes: readonly string[]): PermissionLevel {
  if (resource.write && scopes.includes(resource.write)) return "write";
  if (resource.manage && scopes.includes(resource.manage)) return "manage";
  if (resource.read && scopes.includes(resource.read)) return "read";
  return "none";
}

/** A key's scopes with one resource set to `level`, in the order the API lists scopes. */
export function withLevel(scopes: readonly ApiKeyScope[], resource: PermissionResource, level: PermissionLevel): ApiKeyScope[] {
  const own = [resource.read, resource.write, resource.manage].filter(Boolean);
  const next = new Set<ApiKeyScope>([...scopes.filter((scope) => !own.includes(scope)), ...scopesForLevel(resource, level)]);
  return apiKeyScopes.filter((scope) => next.has(scope));
}

/** Every offered scope, plus any the key already holds that the page doesn't offer, so saving keeps them. */
export function allScopes(scopes: readonly ApiKeyScope[], offered: readonly ApiKeyScope[]): ApiKeyScope[] {
  const next = new Set<ApiKeyScope>([...scopes, ...offered]);
  return apiKeyScopes.filter((scope) => next.has(scope));
}

/** Whether a key holds every scope the page offers. */
export function holdsAll(scopes: readonly ApiKeyScope[], offered: readonly ApiKeyScope[]): boolean {
  return offered.length > 0 && offered.every((scope) => scopes.includes(scope));
}
