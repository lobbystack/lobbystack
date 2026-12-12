import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const fixture = vi.hoisted(() => ({
  assertCountry: vi.fn(),
  begin: vi.fn(),
  submitted: vi.fn(),
  abandon: vi.fn(),
  record: vi.fn(),
  submit: vi.fn(),
  discard: vi.fn(),
}));
vi.mock("@lobbystack/domain", async (original) => {
  const domain = await original<typeof import("@lobbystack/domain")>();
  return {
    NUMBER_REGISTRATION_KINDS: domain.NUMBER_REGISTRATION_KINDS,
    isNumberRegistrationCountry: () => true,
    publicRefusalCode: domain.publicRefusalCode,
    refusalReason: domain.refusalReason,
    neutralRefusal: domain.neutralRefusal,
    recordProductEventBestEffort: fixture.record,
    assertNumberRegistrationCountry: fixture.assertCountry,
    beginNumberRegistration: fixture.begin,
    recordNumberRegistrationSubmitted: fixture.submitted,
    abandonNumberRegistration: fixture.abandon,
    listNumberRegistrations: vi.fn(),
  };
});
// The real body reader and refusal report; only the session and the business are faked.
vi.mock("@/lib/operator-request", async (original) => ({
  ...await original<typeof import("@/lib/operator-request")>(),
  requireOperator: async (request: Request) => ({ request, userId: "user", businessId: "business", domain: { db: "app" } }),
}));
vi.mock("@/lib/auth", () => ({ getSession: async () => null }));
vi.mock("@/lib/domain-context", () => ({ createDomainContext: () => ({ db: "app" }) }));
vi.mock("@/lib/telephony", () => ({
  getTelephony: () => ({
    numbersCarrier: () => "telnyx",
    carriers: {
      telnyx: {
        registrar: { requirements: async () => ({ carrier: "telnyx", countryCode: "FR", kind: "local", fields: [], documents: [], address: false, fileTypes: ["application/pdf"] }), submit: fixture.submit, discard: fixture.discard },
        inventory: { getPhoneNumberMonthlyPrice: async () => ({ monthlyCents: 100 }) },
      },
    },
  }),
}));

import { neutralRefusal } from "@lobbystack/domain";
import { maxSubmissionBytes } from "@/lib/number-registrations";
import { POST } from "./route";

const url = "http://localhost:3000/api/phone-numbers/registrations?businessId=business&countryCode=FR";
// No documents, so the cap is the form allowance alone.
const limit = maxSubmissionBytes({ carrier: "telnyx", countryCode: "FR", kind: "local", fields: [], documents: [], address: false, fileTypes: [] });

function form(): FormData {
  const body = new FormData();
  body.set("businessName", "Acme");
  body.set("selection", JSON.stringify({ city: "Paris" }));
  return body;
}

/** A multipart body streamed in chunks, with no content-length, as a chunked upload sends it. */
function streamed(size: number, headers: Record<string, string> = {}) {
  const chunk = new Uint8Array(64 * 1024).fill(97);
  let sent = 0;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= size) return controller.close();
      controller.enqueue(chunk);
      sent += chunk.byteLength;
    },
    cancel,
  });
  const request = new Request(url, { method: "POST", body, duplex: "half", headers: { "content-type": "multipart/form-data; boundary=x", ...headers } } as RequestInit);
  return { request, cancel, sent: () => sent };
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.assertCountry.mockResolvedValue(undefined);
  fixture.begin.mockResolvedValue({ id: "registration", kind: "local" });
  fixture.submit.mockResolvedValue({ registrationId: "carrier-registration", documentIds: [] });
  fixture.discard.mockResolvedValue(undefined);
});

describe("submitting a registration", () => {
  it("stops reading a streamed body with no length at the limit", async () => {
    const upload = streamed(limit * 4);
    expect(upload.request.headers.get("content-length")).toBeNull();
    const response = await POST(upload.request);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "The request body is too large.", code: "body_too_large" });
    expect(upload.cancel).toHaveBeenCalled();
    expect(upload.sent()).toBeLessThan(limit * 2);
    expect(fixture.begin).not.toHaveBeenCalled();
  });

  it("stops reading a body larger than its content-length claims", async () => {
    const upload = streamed(limit * 4, { "content-length": "1" });
    const response = await POST(upload.request);
    expect(response.status).toBe(413);
    expect(upload.cancel).toHaveBeenCalled();
    expect(fixture.begin).not.toHaveBeenCalled();
  });

  it("submits a valid form", async () => {
    const response = await POST(new Request(url, { method: "POST", body: form() }));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: "registration", status: "in_review" });
    expect(fixture.begin).toHaveBeenCalledWith({ db: "app" }, expect.objectContaining({ userId: "user", businessId: "business", countryCode: "FR", carrier: "telnyx", selection: { city: "Paris" }, monthlyPriceCents: 100 }));
    expect(fixture.submit).toHaveBeenCalledWith(expect.objectContaining({ countryCode: "FR", businessName: "Acme", label: "LobbyStack registration" }));
  });

  it("deletes the carrier's registration when the database can't record it", async () => {
    fixture.submitted.mockRejectedValueOnce(new Error("connection reset"));
    const response = await POST(new Request(url, { method: "POST", body: form() }));
    expect(response.status).toBe(500);
    expect(fixture.discard).toHaveBeenCalledWith({ registrationId: "carrier-registration", documentIds: [] });
    expect(fixture.abandon).toHaveBeenCalledWith({ db: "app" }, { userId: "user", businessId: "business", registrationId: "registration" });
  });

  it("answers 504 and drops the registration when the carrier doesn't answer in time", async () => {
    // What the registrars throw once a carrier call times out: RegistrationTimeoutError.
    fixture.submit.mockRejectedValueOnce(Object.assign(new Error("Telnyx didn't answer the registration in time."), { name: "RegistrationTimeoutError", status: 504, code: "carrier_timeout" }));
    const response = await POST(new Request(url, { method: "POST", body: form() }));
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ error: "Request failed." });
    expect(fixture.abandon).toHaveBeenCalledWith({ db: "app" }, { userId: "user", businessId: "business", registrationId: "registration" });
    expect(fixture.submitted).not.toHaveBeenCalled();
  });

  it("answers a body that isn't a form with 400", async () => {
    const response = await POST(new Request(url, { method: "POST", body: "not a form", headers: { "content-type": "multipart/form-data; boundary=x" } }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid registration.", code: "invalid_request" });
  });
});

describe("a refused registration", () => {
  it("reports a refused trial's reason to onboarding.request_refused and answers without it", async () => {
    fixture.begin.mockRejectedValue(neutralRefusal("trial_device_limited"));
    const response = await POST(new Request(url, { method: "POST", body: form() }));
    expect(await response.json()).toEqual({ error: "To get a number, choose a plan.", code: "number_trial_unavailable" });
    expect(fixture.record).toHaveBeenCalledWith({ db: "app" }, expect.objectContaining({ name: "onboarding.request_refused", businessId: "business", properties: { path: "/api/phone-numbers/registrations", code: "number_trial_unavailable", reason: "trial_device_limited" } }));
  });

  it("reports the country refusal's reason with the code the response showed", async () => {
    fixture.assertCountry.mockRejectedValue(Object.assign(new Error("Phone numbers aren't available for this workspace in this country."), { status: 409, code: "number_registration_unavailable", reason: "number_country_mismatch" }));
    const response = await POST(new Request(url, { method: "POST", body: form() }));
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toEqual({ error: "Phone numbers aren't available for this workspace in this country.", code: "number_registration_unavailable" });
    expect(JSON.stringify(body)).not.toContain("mismatch");
    expect(fixture.record).toHaveBeenCalledWith({ db: "app" }, expect.objectContaining({ name: "onboarding.request_refused", properties: { path: "/api/phone-numbers/registrations", code: "number_registration_unavailable", reason: "number_country_mismatch" } }));
  });

  it("records nothing for an error that isn't a refusal", async () => {
    fixture.begin.mockRejectedValue(Object.assign(new Error("Exists."), { status: 409, code: "number_registration_exists" }));
    expect((await POST(new Request(url, { method: "POST", body: form() }))).status).toBe(409);
    expect(fixture.record).not.toHaveBeenCalled();
  });
});
