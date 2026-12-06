import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { attachTrialDevice, requestTrialDeviceHash, TRIAL_DEVICE_COOKIE } from "./trial-device";

beforeEach(() => { vi.stubEnv("NUMBER_CLAIM_TOKEN_SECRET", "s".repeat(40)); });
afterEach(() => { vi.unstubAllEnvs(); });

const request = (cookie?: string) => new Request("http://localhost/api/number-trial", cookie ? { headers: { cookie } } : {});
/** The cookie a response sets, as the browser sends it back. */
function issued(response: Response): string {
  const header = response.headers.get("set-cookie") ?? "";
  expect(header).toMatch(new RegExp(`^${TRIAL_DEVICE_COOKIE.replace(".", "\\.")}=[^;]+; Path=/api; HttpOnly; SameSite=Lax; Max-Age=34560000`));
  return header.split(";")[0]!;
}

it("gives a browser without the cookie a signed, httpOnly one, and keeps a valid one", () => {
  const cookie = issued(attachTrialDevice(request(), new Response()));
  expect(attachTrialDevice(request(`other=1; ${cookie}`), new Response()).headers.get("set-cookie")).toBeNull();
});

it("hashes the same device the same way, and two devices differently", () => {
  const first = issued(attachTrialDevice(request(), new Response()));
  const second = issued(attachTrialDevice(request(), new Response()));
  expect(requestTrialDeviceHash(request(first))).toMatch(/^[0-9a-f]{64}$/);
  expect(requestTrialDeviceHash(request(first))).toBe(requestTrialDeviceHash(request(first)));
  expect(requestTrialDeviceHash(request(first))).not.toBe(requestTrialDeviceHash(request(second)));
});

it("ignores a cookie this server didn't sign, and replaces it", () => {
  const cookie = issued(attachTrialDevice(request(), new Response()));
  const [name, value] = cookie.split("=");
  const forged = `${name}=${value!.split(".")[0]}.${"A".repeat(43)}`;
  expect(requestTrialDeviceHash(request(forged))).toBeNull();
  expect(requestTrialDeviceHash(request(`${name}=not-a-device`))).toBeNull();
  expect(requestTrialDeviceHash(request())).toBeNull();
  issued(attachTrialDevice(request(forged), new Response()));
});

it("sets nothing where number claims aren't signed", () => {
  vi.stubEnv("NUMBER_CLAIM_TOKEN_SECRET", "");
  expect(attachTrialDevice(request(), new Response()).headers.get("set-cookie")).toBeNull();
  expect(requestTrialDeviceHash(request(`${TRIAL_DEVICE_COOKIE}=x.y`))).toBeNull();
});
