import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { getNumberClaimTokenSecret } from "./telephony";

/**
 * A long-lived, signed, httpOnly cookie that names the browser, so a free
 * trial number without a text is once per device in 30 days, as it's once per
 * network. The number routes set it when it's missing and pass its keyed hash
 * to the trial checks. Clearing cookies gets a new one, so it's one signal
 * among the network, the time zone and the account's quotas.
 */
export const TRIAL_DEVICE_COOKIE = "lobbystack.device";

// Chrome caps a cookie's lifetime at 400 days.
const lifetimeSeconds = 400 * 86_400;
const DEVICE_ID = /^[A-Za-z0-9_-]{24}$/;

/** The claim-signing secret the network hash uses too, or null where numbers aren't set up. */
function secret(): string | null {
  try {
    return getNumberClaimTokenSecret();
  } catch {
    return null;
  }
}

function sign(id: string, key: string): string {
  return createHmac("sha256", key).update(`trial-device-cookie:${id}`).digest("base64url");
}

/** The device id from a cookie this server signed, or null. */
function deviceId(request: Request, key: string): string | null {
  const value = request.headers.get("cookie")?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${TRIAL_DEVICE_COOKIE}=`))?.slice(TRIAL_DEVICE_COOKIE.length + 1);
  const [id, signature, extra] = value?.split(".") ?? [];
  if (!id || !signature || extra !== undefined || !DEVICE_ID.test(id)) return null;
  const expected = Buffer.from(sign(id, key));
  const actual = Buffer.from(signature);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? id : null;
}

/** The keyed hash the trial records for the request's device, or null without a valid cookie. */
export function requestTrialDeviceHash(request: Request): string | null {
  const key = secret();
  const id = key ? deviceId(request, key) : null;
  return key && id ? createHmac("sha256", key).update(`trial-device:${id}`).digest("hex") : null;
}

/** Gives a browser without a valid device cookie a new one on this response. */
export function attachTrialDevice(request: Request, response: Response): Response {
  const key = secret();
  if (!key || deviceId(request, key)) return response;
  const id = randomBytes(18).toString("base64url");
  const secure = (process.env.APP_BASE_URL ?? "").startsWith("https:") || process.env.NODE_ENV === "production";
  response.headers.append("Set-Cookie", `${TRIAL_DEVICE_COOKIE}=${id}.${sign(id, key)}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=${lifetimeSeconds}${secure ? "; Secure" : ""}`);
  return response;
}
