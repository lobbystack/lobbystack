import { createHmac } from "node:crypto";

import { sql } from "drizzle-orm";

import { isApiKeyScope, MCP_TOOLS_VERSIONS, type ApiKeyScope, type McpToolsVersion, type PartnerRole } from "@lobbystack/shared";

import type { DomainContext } from "../context";
import { derivePepper } from "../publicApi/apiKeys";

// OAuth tokens for MCP clients. Better Auth issues them and stores only an
// HMAC of each one (see storeTokens in the admin auth setup); the MCP endpoint
// hashes a presented token the same way and resolves it through
// app.resolve_oauth_access_token.

/** Prefixes on issued tokens, so a bearer value can be routed without a database lookup and secret scanners can spot them. */
export const OAUTH_ACCESS_TOKEN_PREFIX = "lsa_";
export const OAUTH_REFRESH_TOKEN_PREFIX = "lsr_";

const PEPPER_LABEL = "lobbystack:oauth-token-hash:v1";

export const oauthTokenPepper = (environment: Readonly<Record<string, string | undefined>> = process.env): Buffer => derivePepper(PEPPER_LABEL, "development-only-oauth-token-pepper", environment);

/** The stored form of an access token, refresh token or authorization code (without its prefix). */
export function hashOAuthToken(token: string, type: string, pepper: Buffer = oauthTokenPepper()): string {
  return createHmac("sha256", pepper).update(`${type}:${token}`).digest("hex");
}

export function isOAuthAccessToken(value: string): boolean {
  return value.startsWith(OAUTH_ACCESS_TOKEN_PREFIX) && value.length > OAUTH_ACCESS_TOKEN_PREFIX.length && value.length <= 512;
}

/** A grant's tool set as stored; anything unknown reads as the older, smaller set. */
function mcpToolsVersionOf(value: number | null): McpToolsVersion {
  return value === MCP_TOOLS_VERSIONS.registry ? MCP_TOOLS_VERSIONS.registry : MCP_TOOLS_VERSIONS.handWritten;
}

export type ResolvedOAuthGrant = {
  businessId: string;
  grantId: string;
  userId: string;
  clientId: string;
  clientName: string | null;
  scopes: ApiKeyScope[];
  resources: string[];
  expiresAt: Date;
  /** Which MCP tools the grant reaches: the hand-written ones for a grant approved before the rest were generated. */
  mcpToolsVersion: McpToolsVersion;
};

/**
 * Maps an access token to its grant. Returns null for anything that is not a
 * live token of an active grant held by a current owner or admin.
 */
export async function resolveOAuthAccessToken(context: DomainContext, token: string): Promise<ResolvedOAuthGrant | null> {
  if (!isOAuthAccessToken(token)) return null;
  const hash = hashOAuthToken(token.slice(OAUTH_ACCESS_TOKEN_PREFIX.length), "access_token");
  const result = await context.db.execute<{ business_id: string; grant_id: string; user_id: string; client_id: string; client_name: string | null; scopes: string[] | null; resources: string[] | null; expires_at: Date | string; mcp_tools_version: number | null }>(
    sql`select business_id, grant_id, user_id, client_id, client_name, scopes, resources, expires_at, mcp_tools_version from app.resolve_oauth_access_token(${hash})`,
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    businessId: row.business_id,
    grantId: row.grant_id,
    userId: row.user_id,
    clientId: row.client_id,
    clientName: row.client_name,
    scopes: (row.scopes ?? []).filter(isApiKeyScope),
    resources: row.resources ?? [],
    expiresAt: new Date(row.expires_at),
    mcpToolsVersion: mcpToolsVersionOf(row.mcp_tools_version),
  };
}

/** Records use of a grant, at most once a minute, for the connected apps list. */
export async function touchOAuthGrant(context: DomainContext, grantId: string): Promise<void> {
  await context.db.execute(sql`select app.touch_oauth_grant(${grantId})`);
}

/**
 * An agency grant: one person on a partner's team connected an MCP client to
 * the partner rather than to one business (ADR 0011). `role` is their role on
 * the team as the database has it on this request.
 */
export type ResolvedPartnerOAuthGrant = {
  partnerId: string;
  grantId: string;
  userId: string;
  role: PartnerRole;
  clientId: string;
  clientName: string | null;
  scopes: ApiKeyScope[];
  resources: string[];
  expiresAt: Date;
  /** Which MCP tools the grant reaches: the hand-written ones for a grant approved before the rest were generated. */
  mcpToolsVersion: McpToolsVersion;
};

/** The reference_id an agency grant and its tokens carry: the partner, prefixed so it never reads as a business id. */
export function partnerOAuthReference(partnerId: string): string {
  return `partner:${partnerId.toLowerCase()}`;
}

/**
 * Maps an access token to its agency grant. Returns null for anything that is
 * not a live token of an active grant whose person is still on the partner's
 * team, which covers every business grant too.
 */
export async function resolvePartnerOAuthAccessToken(context: DomainContext, token: string): Promise<ResolvedPartnerOAuthGrant | null> {
  if (!isOAuthAccessToken(token)) return null;
  const hash = hashOAuthToken(token.slice(OAUTH_ACCESS_TOKEN_PREFIX.length), "access_token");
  const result = await context.db.execute<{ partner_id: string; grant_id: string; user_id: string; partner_role: PartnerRole; client_id: string; client_name: string | null; scopes: string[] | null; resources: string[] | null; expires_at: Date | string; mcp_tools_version: number | null }>(
    sql`select partner_id, grant_id, user_id, partner_role, client_id, client_name, scopes, resources, expires_at, mcp_tools_version from app.resolve_partner_oauth_access_token(${hash})`,
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    partnerId: row.partner_id,
    grantId: row.grant_id,
    userId: row.user_id,
    role: row.partner_role,
    clientId: row.client_id,
    clientName: row.client_name,
    scopes: (row.scopes ?? []).filter(isApiKeyScope),
    resources: row.resources ?? [],
    expiresAt: new Date(row.expires_at),
    mcpToolsVersion: mcpToolsVersionOf(row.mcp_tools_version),
  };
}
