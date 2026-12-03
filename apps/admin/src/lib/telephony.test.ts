import { afterEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { requireNumberSearch } from "./telephony";

afterEach(() => vi.unstubAllEnvs());

it("answers 503 phone_numbers_unavailable when no carrier the deployment buys numbers from has credentials", async () => {
  vi.stubEnv("TWILIO_ACCOUNT_SID", "");
  vi.stubEnv("TWILIO_AUTH_TOKEN", "");
  let refusal: unknown;
  try { requireNumberSearch(); } catch (error) { refusal = error; }
  expect(refusal).toBeInstanceOf(Response);
  expect((refusal as Response).status).toBe(503);
  expect(await (refusal as Response).json()).toMatchObject({ code: "phone_numbers_unavailable" });
});
