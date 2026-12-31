import { createHmac, timingSafeEqual } from "node:crypto";

/** The Graph API version this adapter is written against. */
export const INSTAGRAM_GRAPH_VERSION = "v26.0";
/** Legacy Instagram Login scopes: the account's name and ID, and its direct messages. */
export const INSTAGRAM_SCOPES = ["instagram_business_basic", "instagram_business_manage_messages"] as const;
/** Meta Unified Login scopes configured in the Business Login configuration (`config_id`). */
export const INSTAGRAM_UNIFIED_LOGIN_SCOPES = ["instagram_basic", "instagram_manage_messages"] as const;
/** Instagram rejects a text message longer than this many UTF-8 bytes. */
export const INSTAGRAM_TEXT_LIMIT_BYTES = 1000;
/** Far-future sentinel stored in `token_expires_at` for non-expiring System-User Access Tokens. */
export const INSTAGRAM_NON_EXPIRING_TOKEN_EXPIRES_AT = "9999-12-31T00:00:00.000Z";

const NON_EXPIRING_SENTINEL_MIN_MS = Date.UTC(9000, 0, 1);
const LEGACY_GRAPH = `https://graph.instagram.com/${INSTAGRAM_GRAPH_VERSION}`;
const UNIFIED_GRAPH = `https://graph.facebook.com/${INSTAGRAM_GRAPH_VERSION}`;
const REQUEST_TIMEOUT_MS = 15_000;

export function nonExpiringInstagramTokenDate(): Date {
  return new Date(INSTAGRAM_NON_EXPIRING_TOKEN_EXPIRES_AT);
}

export function isNonExpiringInstagramTokenDate(expiresAt: Date): boolean {
  return expiresAt.getTime() >= NON_EXPIRING_SENTINEL_MIN_MS;
}

export type InstagramConfig = {
  appId: string;
  appSecret: string;
  redirectUri: string;
  /** Meta Business Login configuration ID (`config_id`). When set, uses Unified Login and `graph.facebook.com`. */
  loginConfigId?: string;
};

/**
 * A failed Instagram API call. `reconnectRequired` means the token no longer
 * works (OAuth error 190), so the account must be connected again.
 * `permanent` means retrying the same request won't help, for example a
 * message sent outside Instagram's 24-hour reply window.
 */
export class InstagramApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: number | undefined,
    readonly reconnectRequired: boolean,
    readonly permanent: boolean,
  ) {
    super(message);
    this.name = "InstagramApiError";
  }
}

type GraphError = { error?: { message?: string; code?: number; error_subcode?: number; type?: string }; error_type?: string; code?: number; error_message?: string };

async function graphError(response: Response, action: string): Promise<InstagramApiError> {
  const body = await response.json().catch(() => ({})) as GraphError;
  const code = body.error?.code ?? body.code;
  const reconnectRequired = code === 190 || (body.error?.type === "OAuthException" && response.status === 401);
  // 4xx other than rate limits (code 4, 17, 32, 613) won't succeed on retry.
  const rateLimited = response.status === 429 || [4, 17, 32, 613].includes(code ?? -1);
  const permanent = reconnectRequired || (response.status >= 400 && response.status < 500 && !rateLimited);
  // Provider messages can quote request content, so only the action, status and code are kept.
  return new InstagramApiError(`Instagram ${action} failed with status ${response.status}${code !== undefined ? ` (code ${code})` : ""}.`, response.status, code, reconnectRequired, permanent);
}

/**
 * Splits a reply into pieces Instagram accepts, breaking at paragraph,
 * sentence or word boundaries where it can.
 */
export function splitInstagramText(text: string, limitBytes = INSTAGRAM_TEXT_LIMIT_BYTES): string[] {
  const bytes = (value: string) => Buffer.byteLength(value, "utf8");
  const parts: string[] = [];
  let rest = text.trim();
  while (rest && bytes(rest) > limitBytes) {
    // The longest prefix within the limit, counted in whole code points.
    let end = 0;
    let size = 0;
    for (const char of rest) {
      const charBytes = bytes(char);
      if (size + charBytes > limitBytes) break;
      size += charBytes;
      end += char.length;
    }
    const window = rest.slice(0, end);
    const breakAt = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "), window.lastIndexOf("\n"));
    const cut = breakAt > end / 2 ? breakAt + 1 : window.lastIndexOf(" ") > end / 2 ? window.lastIndexOf(" ") : end;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Checks Meta's X-Hub-Signature-256 header: an HMAC-SHA256 of the raw body with the app secret. */
export function verifyInstagramWebhookSignature(rawBody: string, signatureHeader: string | null, appSecret: string): boolean {
  if (!signatureHeader?.startsWith("sha256=") || !appSecret) return false;
  const received = Buffer.from(signatureHeader.slice("sha256=".length), "hex");
  const expected = createHmac("sha256", appSecret).update(rawBody, "utf8").digest();
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export class InstagramProvider {
  private readonly loginConfigId: string | undefined;

  constructor(private readonly config: InstagramConfig) {
    const id = config.loginConfigId?.trim();
    this.loginConfigId = id || undefined;
  }

  /** True when the provider uses Meta Unified Login (`config_id` + `graph.facebook.com`). */
  get isUnifiedLogin(): boolean {
    return Boolean(this.loginConfigId);
  }

  private get graphBaseUrl(): string {
    return this.loginConfigId ? UNIFIED_GRAPH : LEGACY_GRAPH;
  }

  buildAuthorizationUrl(input: { state: string; forceReauth?: boolean }): string {
    if (this.loginConfigId) {
      const url = new URL(`https://www.facebook.com/${INSTAGRAM_GRAPH_VERSION}/dialog/oauth`);
      url.searchParams.set("client_id", this.config.appId);
      url.searchParams.set("redirect_uri", this.config.redirectUri);
      url.searchParams.set("config_id", this.loginConfigId);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("override_default_response_type", "true");
      if (input.forceReauth) url.searchParams.set("prompt", "login");
      url.searchParams.set("state", input.state);
      return url.toString();
    }
    const url = new URL("https://www.instagram.com/oauth/authorize");
    url.searchParams.set("client_id", this.config.appId);
    url.searchParams.set("redirect_uri", this.config.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", INSTAGRAM_SCOPES.join(","));
    url.searchParams.set("enable_fb_login", "false");
    // Asks for a login again instead of reusing the Instagram account signed in to the browser.
    if (input.forceReauth) url.searchParams.set("force_reauth", "true");
    url.searchParams.set("state", input.state);
    return url.toString();
  }

  /**
   * Swaps the authorization code for an access token.
   * - Unified Login: single `graph.facebook.com` exchange returning a System-User Access Token (non-expiring `expiresIn: null`) and granted permissions from `/me/permissions`.
   * - Legacy Instagram Login: short-lived code swap followed by a 60-day long-lived exchange.
   */
  async exchangeCode(code: string): Promise<{ accessToken: string; expiresIn: number | null; permissions: string[] }> {
    // Meta redirects can append "#_" to the code; it isn't part of it.
    const cleanCode = code.replace(/#_$/, "");
    if (this.loginConfigId) {
      const tokenUrl = new URL(`${UNIFIED_GRAPH}/oauth/access_token`);
      tokenUrl.searchParams.set("client_id", this.config.appId);
      tokenUrl.searchParams.set("client_secret", this.config.appSecret);
      tokenUrl.searchParams.set("redirect_uri", this.config.redirectUri);
      tokenUrl.searchParams.set("code", cleanCode);
      const response = await fetch(tokenUrl, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) throw await graphError(response, "token exchange");
      const token = await this.readToken(response, { allowNonExpiring: true });
      const permissions = await this.fetchGrantedPermissions(token.accessToken);
      return { ...token, permissions };
    }
    const response = await fetch("https://api.instagram.com/oauth/access_token", {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.config.appId, client_secret: this.config.appSecret, grant_type: "authorization_code", redirect_uri: this.config.redirectUri, code: cleanCode }),
    });
    if (!response.ok) throw await graphError(response, "token exchange");
    const payload = await response.json() as { access_token?: string; permissions?: string | string[]; data?: Array<{ access_token?: string; permissions?: string }> };
    const shortLived = payload.access_token ?? payload.data?.[0]?.access_token;
    if (!shortLived) throw new InstagramApiError("Instagram token exchange returned no token.", 502, undefined, false, false);
    const rawPermissions = payload.permissions ?? payload.data?.[0]?.permissions ?? "";
    const permissions = (Array.isArray(rawPermissions) ? rawPermissions : rawPermissions.split(",")).map((value) => value.trim()).filter(Boolean);
    const url = new URL("https://graph.instagram.com/access_token");
    url.searchParams.set("grant_type", "ig_exchange_token");
    url.searchParams.set("client_secret", this.config.appSecret);
    url.searchParams.set("access_token", shortLived);
    const longLived = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!longLived.ok) throw await graphError(longLived, "long-lived token exchange");
    return { ...await this.readToken(longLived, { allowNonExpiring: false }), permissions };
  }

  /**
   * Extends a legacy 60-day long-lived token. In Unified Login mode, System-User Access Tokens
   * do not expire and cannot use `graph.instagram.com/refresh_access_token`, so this returns immediately.
   */
  async refreshAccessToken(accessToken: string): Promise<{ accessToken: string; expiresIn: number | null }> {
    if (this.loginConfigId) return { accessToken, expiresIn: null };
    const url = new URL("https://graph.instagram.com/refresh_access_token");
    url.searchParams.set("grant_type", "ig_refresh_token");
    url.searchParams.set("access_token", accessToken);
    const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) throw await graphError(response, "token refresh");
    return await this.readToken(response, { allowNonExpiring: false });
  }

  /** The professional account's ID, the one Instagram's webhooks name, and its username. */
  async getAccount(accessToken: string): Promise<{ instagramUserId: string; username?: string }> {
    if (this.loginConfigId) {
      const url = new URL(`${UNIFIED_GRAPH}/me/assigned_instagram_accounts`);
      url.searchParams.set("fields", "id,username");
      const response = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) throw await graphError(response, "account lookup");
      const payload = await response.json() as { data?: Array<{ id?: string | number; username?: string }> };
      const account = payload.data?.[0];
      if (!account || account.id === undefined || account.id === "") {
        throw new InstagramApiError("Instagram account lookup returned no assigned Instagram accounts. Confirm an Instagram professional account is assigned in Meta Business Portfolio and selected during login.", 502, undefined, false, false);
      }
      return { instagramUserId: String(account.id), ...(account.username ? { username: account.username } : {}) };
    }
    const url = new URL(`${LEGACY_GRAPH}/me`);
    url.searchParams.set("fields", "user_id,username");
    const response = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) throw await graphError(response, "account lookup");
    const payload = await response.json() as { user_id?: string | number; username?: string };
    if (payload.user_id === undefined || payload.user_id === "") throw new InstagramApiError("Instagram account lookup returned no account ID.", 502, undefined, false, false);
    return { instagramUserId: String(payload.user_id), ...(payload.username ? { username: payload.username } : {}) };
  }

  /** Turns on message webhooks for the account. Meta sends them to the app's configured callback URL. */
  async subscribeToMessages(input: { accessToken: string; instagramUserId: string }): Promise<void> {
    const url = new URL(`${this.graphBaseUrl}/${encodeURIComponent(input.instagramUserId)}/subscribed_apps`);
    url.searchParams.set("subscribed_fields", "messages");
    const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${input.accessToken}` }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) throw await graphError(response, "webhook subscription");
  }

  /** Sends one text message, at most INSTAGRAM_TEXT_LIMIT_BYTES long. */
  async sendTextMessage(input: { accessToken: string; instagramUserId: string; recipientId: string; text: string }): Promise<{ messageId: string }> {
    const response = await fetch(`${this.graphBaseUrl}/${encodeURIComponent(input.instagramUserId)}/messages`, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { authorization: `Bearer ${input.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ recipient: { id: input.recipientId }, message: { text: input.text } }),
    });
    if (!response.ok) throw await graphError(response, "message send");
    const payload = await response.json() as { message_id?: string };
    if (!payload.message_id) throw new InstagramApiError("Instagram message send returned no message ID.", 502, undefined, false, false);
    return { messageId: payload.message_id };
  }

  private async fetchGrantedPermissions(accessToken: string): Promise<string[]> {
    const response = await fetch(`${UNIFIED_GRAPH}/me/permissions`, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw await graphError(response, "permissions lookup");
    const payload = await response.json() as { data?: Array<{ permission?: string; status?: string }> };
    return (payload.data ?? [])
      .filter((entry) => entry.status === "granted" && typeof entry.permission === "string" && entry.permission.trim().length > 0)
      .map((entry) => entry.permission!.trim());
  }

  private async readToken(response: Response, options: { allowNonExpiring: true }): Promise<{ accessToken: string; expiresIn: number | null }>;
  private async readToken(response: Response, options: { allowNonExpiring: false }): Promise<{ accessToken: string; expiresIn: number }>;
  private async readToken(response: Response, options: { allowNonExpiring: boolean }): Promise<{ accessToken: string; expiresIn: number | null }> {
    const payload = await response.json() as { access_token?: string; expires_in?: number | null };
    if (!payload.access_token) {
      throw new InstagramApiError("Instagram returned an invalid token response.", 502, undefined, false, false);
    }
    if (options.allowNonExpiring && (payload.expires_in === undefined || payload.expires_in === null || payload.expires_in === 0)) {
      return { accessToken: payload.access_token, expiresIn: null };
    }
    if (typeof payload.expires_in !== "number" || !Number.isFinite(payload.expires_in) || payload.expires_in <= 0) {
      throw new InstagramApiError("Instagram returned an invalid token response.", 502, undefined, false, false);
    }
    return { accessToken: payload.access_token, expiresIn: payload.expires_in };
  }
}
