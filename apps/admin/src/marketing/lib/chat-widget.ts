/**
 * LobbyStack's own website chat on lobbystack.com. The key is publishable: it
 * sits in every page's HTML, and the dashboard accepts it only from the
 * websites listed on it, which is https://lobbystack.com alone.
 *
 * It lives here rather than in a build variable because it belongs to the
 * production site and nothing else: the layout renders the widget only when
 * the build's site URL is https://lobbystack.com, so staging and self-hosted
 * builds never load it. To change the key, create one in the LobbyStack
 * business's Website chat settings and replace it here.
 *
 * Plain constants only: security-headers.ts imports this file into the proxy.
 */
export const MARKETING_CHAT_WIDGET_ORIGIN = "https://app.lobbystack.com";
export const MARKETING_CHAT_WIDGET_KEY = "wk_live_7STKIPEFWM1Dc0ojKeNDavYYqK4pEnZw";

/** The keyed loader, which applies the look saved for the key in the dashboard. */
export const MARKETING_CHAT_WIDGET_LOADER = `${MARKETING_CHAT_WIDGET_ORIGIN}/embed.js?key=${MARKETING_CHAT_WIDGET_KEY}`;
