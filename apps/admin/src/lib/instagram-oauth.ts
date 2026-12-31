import { randomUUID } from "node:crypto";

import { normalizeIP } from "@better-auth/core/utils/ip";
import { and, eq, gt } from "drizzle-orm";

import { verifications } from "@lobbystack/db";
import { InstagramProvider } from "@lobbystack/providers";
import { isUuid } from "@lobbystack/shared";

import { getAuthDatabase } from "./auth";
import { enforceFixedWindow, fixedWindowLimit, type FixedWindowLimit } from "./fixed-window-limit";
import { oauthStartOriginValid, keyedStateDigest, oauthPayloadCurrent, signOAuthPayload, verifyOAuthPayload } from "./signed-oauth-state";

/**
 * `origin` names the partner's host the connection started on, and is absent
 * on the host's domain. `agentId` names the agent the account should answer
 * as; a state from before agents, or without one, leaves that to the default.
 */
type InstagramOAuthState = { userId: string; businessId: string; agentId?: string; origin?: string; issuedAt: number; nonce: string };

const STATE_LIFETIME_MS = 10 * 60_000;
const hour = 60 * 60;

/** Instagram OAuth provider, using Meta Unified Login when INSTAGRAM_LOGIN_CONFIG_ID is set. */
export function instagramProvider(): InstagramProvider {
  const appId = process.env.INSTAGRAM_APP_ID;
  const appSecret = process.env.INSTAGRAM_APP_SECRET;
  const redirectUri = process.env.INSTAGRAM_REDIRECT_URI;
  const loginConfigId = process.env.INSTAGRAM_LOGIN_CONFIG_ID?.trim() || undefined;
  if (!appId || !appSecret || !redirectUri) throw Object.assign(new Error("Instagram isn't set up on this server."), { status: 503, code: "instagram_not_configured" });
  return new InstagramProvider({ appId, appSecret, redirectUri, ...(loginConfigId ? { loginConfigId } : {}) });
}

export function instagramConfigured(): boolean {
  return Boolean(process.env.INSTAGRAM_APP_ID && process.env.INSTAGRAM_APP_SECRET && process.env.INSTAGRAM_REDIRECT_URI && process.env.ENCRYPTION_KEY);
}

const UNCONFIGURED = "Instagram OAuth signing is not configured.";

/** A state for a connection started on the host's domain, or on the partner's host `origin` names, where its callback finishes. */
export function createInstagramOAuthState(input: { userId: string; businessId: string; agentId?: string | undefined; origin?: string | null }): string {
  const { origin, agentId, ...rest } = input;
  return signOAuthPayload("instagram:state", { ...rest, ...(agentId ? { agentId } : {}), ...(origin ? { origin } : {}), issuedAt: Date.now(), nonce: randomUUID() }, UNCONFIGURED);
}

export function verifyInstagramOAuthState(value: string): InstagramOAuthState | null {
  const state = verifyOAuthPayload("instagram:state", value);
  if (!state || typeof state.userId !== "string" || !state.userId || typeof state.businessId !== "string" || !state.businessId || (state.agentId !== undefined && !isUuid(state.agentId)) || !oauthStartOriginValid(state.origin) || !oauthPayloadCurrent(state, STATE_LIFETIME_MS)) return null;
  return state as InstagramOAuthState;
}

const identifier = (state: string) => `instagram:${keyedStateDigest("instagram", state, UNCONFIGURED)}`;

export async function storeInstagramOAuthState(state: string): Promise<void> {
  const parsed = verifyInstagramOAuthState(state);
  if (!parsed) throw new Error("Invalid Instagram authorization state.");
  await getAuthDatabase().db.insert(verifications).values({ identifier: identifier(state), value: `${parsed.userId}:${parsed.businessId}`, expiresAt: new Date(parsed.issuedAt + STATE_LIFETIME_MS) });
}

/** Uses up the state, so a callback can't be replayed. */
export async function consumeInstagramOAuthState(state: string, userId: string, businessId: string): Promise<boolean> {
  const rows = await getAuthDatabase().db.delete(verifications).where(and(eq(verifications.identifier, identifier(state)), eq(verifications.value, `${userId}:${businessId}`), gt(verifications.expiresAt, new Date()))).returning({ id: verifications.id });
  return rows.length === 1;
}

/** Bounds the login flow per operator, business and trusted client IP. */
export async function enforceInstagramOAuthRateLimits(input: { operation: "start" | "callback"; userId?: string | undefined; businessId?: string | undefined; ip?: string | undefined }) {
  const limits: FixedWindowLimit[] = [];
  const limit = (name: string, key: string, maximum: number, reason: string) => fixedWindowLimit("instagram-oauth", name, key, maximum, hour, reason);
  if (input.ip) limits.push(limit("ip-hour", `${input.operation}:${normalizeIP(input.ip, { ipv6Subnet: 64 })}`, input.userId ? 30 : 120, "rate_limit_ip_hour"));
  else if (!input.userId) limits.push(limit("ip-unattributed-hour", input.operation, 600, "rate_limit_ip_unattributed"));
  if (input.userId) limits.push(limit("user-hour", `${input.operation}:${input.userId}`, 20, "rate_limit_user_hour"));
  if (input.businessId) limits.push(limit("business-hour", `${input.operation}:${input.businessId}`, 60, "rate_limit_business_hour"));
  return await enforceFixedWindow(limits);
}
