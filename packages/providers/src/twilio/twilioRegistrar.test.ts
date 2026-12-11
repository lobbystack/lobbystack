import { describe, expect, it } from "vitest";

import { isRegistrationDiscardError, isRegistrationInvalidError, isRegistrationMissingError, isRegistrationTimeoutError, type RegistrationSubmission } from "../telephony/numberRegistration";
import { createTwilioRegistrar, twilioRequirements } from "./twilioRegistrar";

// France, local, business: Twilio's Regulations API on 2026-12-04, trimmed.
const france = {
  sid: "RN8167296a197662fee28116709abd15e3",
  requirements: {
    end_user: [{ fields: ["business_name", "business_registration_number", "business_website", "first_name", "last_name", "email"], detailed_fields: [{ machine_name: "business_registration_number", friendly_name: "Business Registration Number" }, { machine_name: "email", friendly_name: "Email" }] }],
    supporting_document: [
      [{ name: "Proof of Business Identity", requirement_name: "business_name_info", accepted_documents: [{ type: "commercial_registrar_excerpt", name: "Excerpt from the commercial register", fields: ["business_name", "business_registration_number"] }] }],
      [{ name: "Proof of Business Address", requirement_name: "business_address_proof_info", accepted_documents: [{ type: "commercial_registrar_excerpt", name: "Excerpt from the commercial register", fields: ["address_sids"] }, { type: "utility_bill", name: "Utility bill", fields: ["address_sids"] }] }],
    ],
  },
};

type Call = { method: string; url: string; body: URLSearchParams | FormData | undefined; signal: AbortSignal | undefined };

/** Never answers: rejects when the request's signal aborts, as fetch does. */
function unanswered(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
}

/** Answers after `ms`, unless the request's signal aborts first. */
async function after(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  await Promise.race([new Promise((resolve) => setTimeout(resolve, ms)), unanswered(signal)]);
}

function fakeTwilio(answers: { evaluation?: unknown; bundleStatus?: string; hang?: string; delayMs?: number } = {}) {
  const calls: Call[] = [];
  let sid = 0;
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body as URLSearchParams | FormData | undefined, signal: init?.signal ?? undefined });
    if (method !== "DELETE" && answers.hang && url.includes(answers.hang)) return await unanswered(init?.signal);
    if (method !== "DELETE" && answers.delayMs) await after(answers.delayMs, init?.signal);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    const path = new URL(url).pathname;
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (path.endsWith("/Regulations")) return json(200, { results: [france] });
    const evaluation = answers.evaluation ?? { status: "compliant", results: [] };
    if (path.endsWith("/Evaluations")) return method === "GET" ? json(200, { results: [evaluation] }) : json(201, evaluation);
    if (/\/Bundles\/BU\w+$/.test(path) && method === "GET") return json(200, { status: answers.bundleStatus ?? "pending-review" });
    sid += 1;
    const prefix = path.includes("Addresses") ? "AD" : path.includes("EndUsers") ? "IT" : path.includes("SupportingDocuments") ? "RD" : path.includes("ItemAssignments") ? "BV" : "BU";
    return json(201, { sid: `${prefix}${String(sid).padStart(32, "0")}` });
  };
  return { calls, fetch: fetch as typeof globalThis.fetch };
}

const submission: RegistrationSubmission = {
  countryCode: "FR",
  kind: "local",
  label: "LobbyStack registration-1",
  businessName: "Boulangerie Martin",
  fields: { business_registration_number: "123456789", business_website: "https://example.invalid", first_name: "Claire", last_name: "Martin", email: "claire@example.invalid" },
  address: { street: "12 rue de la Paix", city: "Paris", postalCode: "75002", countryCode: "FR" },
  documents: [
    { key: "business_name_info", type: "commercial_registrar_excerpt", file: { name: "kbis.pdf", contentType: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70]) } },
    { key: "business_address_proof_info", type: "utility_bill", file: { name: "bill.pdf", contentType: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70]) } },
  ],
  statusCallbackUrl: "https://app.example.invalid/api/webhooks/twilio/regulatory?registrationId=1",
};

describe("twilioRequirements", () => {
  it("asks for the end user's fields, each document with its accepted types, and the address a document proves", () => {
    const requirements = twilioRequirements(france, { countryCode: "fr", kind: "local" });
    expect(requirements.fields.map((field) => field.key)).toEqual(["business_registration_number", "business_website", "first_name", "last_name", "email"]);
    expect(requirements.fields.find((field) => field.key === "email")).toMatchObject({ label: "Email", input: "email" });
    expect(requirements.fields.find((field) => field.key === "business_website")?.input).toBe("url");
    expect(requirements.documents).toEqual([
      { key: "business_name_info", label: "Proof of Business Identity", types: [{ type: "commercial_registrar_excerpt", label: "Excerpt from the commercial register" }] },
      { key: "business_address_proof_info", label: "Proof of Business Address", types: [{ type: "commercial_registrar_excerpt", label: "Excerpt from the commercial register" }, { type: "utility_bill", label: "Utility bill" }] },
    ]);
    expect(requirements).toMatchObject({ carrier: "twilio", countryCode: "FR", address: true });
  });

  it("adds a field only a document needs, such as an ID's number", () => {
    const regulation = { requirements: { end_user: [{ fields: ["business_name", "first_name"] }], supporting_document: [[{ name: "ID", requirement_name: "name_of_auth_rep_info", accepted_documents: [{ type: "passport", name: "Passport", fields: ["first_name", "document_number"] }] }]] } };
    expect(twilioRequirements(regulation, { countryCode: "IT", kind: "mobile" }).fields.map((field) => field.key)).toEqual(["first_name", "document_number"]);
  });
});

describe("createTwilioRegistrar", () => {
  it("creates the address, end user, documents and bundle, assigns them, evaluates and submits for review", async () => {
    const twilio = fakeTwilio();
    const registrar = createTwilioRegistrar({ accountSid: "AC1", authToken: "token", email: "numbers@example.invalid", fetch: twilio.fetch });
    const created = await registrar.submit(submission);
    expect(created.registrationId).toMatch(/^BU/);
    expect(created.addressId).toMatch(/^AD/);
    expect(created.endUserId).toMatch(/^IT/);
    expect(created.documentIds).toHaveLength(2);
    const posts = twilio.calls.filter((call) => call.method === "POST");
    const endUser = posts.find((call) => call.url.endsWith("/EndUsers"))!.body as URLSearchParams;
    expect(JSON.parse(endUser.get("Attributes")!)).toEqual({ business_name: "Boulangerie Martin", business_registration_number: "123456789", business_website: "https://example.invalid", first_name: "Claire", last_name: "Martin", email: "claire@example.invalid" });
    const uploads = posts.filter((call) => call.url.startsWith("https://numbers-upload.twilio.com/"));
    expect(uploads).toHaveLength(2);
    expect(JSON.parse((uploads[1]!.body as FormData).get("Attributes") as string)).toEqual({ address_sids: [created.addressId] });
    const bundle = posts.find((call) => call.url.endsWith("/Bundles"))!.body as URLSearchParams;
    expect(Object.fromEntries(bundle)).toMatchObject({ IsoCountry: "FR", NumberType: "local", EndUserType: "business", Email: "numbers@example.invalid", StatusCallback: submission.statusCallbackUrl });
    expect(posts.filter((call) => call.url.endsWith("/ItemAssignments"))).toHaveLength(3);
    expect((posts.at(-1)!.body as URLSearchParams).get("Status")).toBe("pending-review");
    expect(twilio.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  it("deletes everything it created when Twilio's evaluation flags an item, and names it", async () => {
    const twilio = fakeTwilio({ evaluation: { status: "noncompliant", results: [{ passed: false, requirement_name: "business_name_info", invalid: [{ object_field: "business_registration_number" }] }, { passed: true, requirement_name: "business_address_proof_info" }] } });
    const registrar = createTwilioRegistrar({ accountSid: "AC1", authToken: "token", fetch: twilio.fetch });
    const error = await registrar.submit(submission).catch((caught: unknown) => caught);
    expect(isRegistrationInvalidError(error)).toBe(true);
    expect((error as { flagged: string[] }).flagged).toEqual(["business_name_info", "business_registration_number"]);
    const deleted = twilio.calls.filter((call) => call.method === "DELETE").map((call) => new URL(call.url).pathname.split("/").slice(-2)[0]);
    expect(deleted).toEqual(expect.arrayContaining(["Bundles", "EndUsers", "SupportingDocuments", "Addresses"]));
    expect(twilio.calls.some((call) => (call.body as URLSearchParams | undefined)?.get?.("Status") === "pending-review")).toBe(false);
  });

  it("stops an upload Twilio doesn't answer, deletes what it created, and fails with a timeout", async () => {
    const twilio = fakeTwilio({ hang: "numbers-upload.twilio.com" });
    const registrar = createTwilioRegistrar({ accountSid: "AC1", authToken: "token", fetch: twilio.fetch, timeouts: { requestMs: 5_000, uploadMs: 20, submitMs: 10_000 } });
    const error = await registrar.submit(submission).catch((caught: unknown) => caught);
    expect(isRegistrationTimeoutError(error)).toBe(true);
    expect(error).toMatchObject({ status: 504, code: "carrier_timeout" });
    const deleted = twilio.calls.filter((call) => call.method === "DELETE").map((call) => new URL(call.url).pathname.split("/").slice(-2)[0]);
    expect(deleted).toEqual(expect.arrayContaining(["EndUsers", "Addresses"]));
    expect(twilio.calls.some((call) => call.url.endsWith("/Bundles"))).toBe(false);
    // Every call, the cleanup's too, carries a signal.
    expect(twilio.calls.every((call) => call.signal instanceof AbortSignal)).toBe(true);
  });

  it("stops at the submission's deadline even when each call answers within its own limit", async () => {
    const twilio = fakeTwilio({ delayMs: 15 });
    const registrar = createTwilioRegistrar({ accountSid: "AC1", authToken: "token", fetch: twilio.fetch, timeouts: { requestMs: 5_000, uploadMs: 5_000, submitMs: 60 } });
    const error = await registrar.submit(submission).catch((caught: unknown) => caught);
    expect(isRegistrationTimeoutError(error)).toBe(true);
    expect(twilio.calls.some((call) => (call.body as URLSearchParams | undefined)?.get?.("Status") === "pending-review")).toBe(false);
    // The cleanup runs after the deadline on its own limits, so the expired deadline doesn't cancel it.
    expect(twilio.calls.filter((call) => call.method === "DELETE").every((call) => call.signal?.aborted === false)).toBe(true);
  });

  it("refuses a submission without the address the regulation needs, before calling Twilio to create anything", async () => {
    const twilio = fakeTwilio();
    const registrar = createTwilioRegistrar({ accountSid: "AC1", authToken: "token", fetch: twilio.fetch });
    const error = await registrar.submit({ ...submission, address: undefined }).catch((caught: unknown) => caught);
    expect((error as { flagged: string[] }).flagged).toEqual(["address"]);
    expect(twilio.calls.filter((call) => call.method === "POST")).toHaveLength(0);
  });

  it.each([
    ["twilio-approved", "approved"],
    ["provisionally-approved", "approved"],
    ["twilio-rejected", "rejected"],
    ["in-review", "in_review"],
    ["pending-review", "in_review"],
  ])("reads a bundle in %s as %s", async (bundleStatus, status) => {
    const registrar = createTwilioRegistrar({ accountSid: "AC1", authToken: "token", fetch: fakeTwilio({ bundleStatus, evaluation: { status: "noncompliant", results: [{ passed: false, requirement_name: "business_name_info", failure_reason: "The document is expired." }] } }).fetch });
    const state = await registrar.status({ registrationId: "BU1" });
    expect(state.status).toBe(status);
    if (status === "rejected") expect(state).toEqual({ status: "rejected", flagged: ["business_name_info"], reason: "The document is expired." });
  });

  it("keeps Twilio's message, which can quote a submitted value, out of the error", async () => {
    const twilio = fakeTwilio();
    const fetch = async (input: string | URL | Request, init?: RequestInit) => new URL(String(input)).pathname.includes("EndUsers")
      ? new Response(JSON.stringify({ code: 20001, message: "Invalid business_registration_number 123456789 for Claire Martin" }), { status: 400 })
      : await twilio.fetch(input, init);
    const registrar = createTwilioRegistrar({ accountSid: "AC1", authToken: "token", fetch: fetch as typeof globalThis.fetch });
    const error = await registrar.submit(submission).catch((caught: unknown) => caught) as Error & { status?: number; code?: number };
    expect(error).toMatchObject({ name: "TwilioRegulatoryError", status: 400, code: 20001, message: "Twilio /v2/RegulatoryCompliance/EndUsers answered 400 with error 20001." });
    expect(String(error.message)).not.toMatch(/123456789|Claire/);
  });

  it("reads a bundle Twilio no longer has as missing", async () => {
    const fetch = async () => new Response(JSON.stringify({ code: 20404, message: "The requested resource was not found" }), { status: 404 });
    const error = await createTwilioRegistrar({ accountSid: "AC1", authToken: "token", fetch: fetch as typeof globalThis.fetch }).status({ registrationId: "BU1" }).catch((caught: unknown) => caught);
    expect(isRegistrationMissingError(error)).toBe(true);
  });

  it("deletes every object even when one fails, skips one already gone, and reports the one Twilio kept", async () => {
    const deleted: string[] = [];
    const fetch = async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      deleted.push(path);
      // A bundle a number still uses can't be deleted; the end user was deleted already.
      if (path.includes("/Bundles/")) return new Response(JSON.stringify({ code: 20409 }), { status: 400 });
      if (path.includes("/EndUsers/")) return new Response(JSON.stringify({ code: 20404 }), { status: 404 });
      return new Response(null, { status: 204 });
    };
    const registrar = createTwilioRegistrar({ accountSid: "AC1", authToken: "token", fetch: fetch as typeof globalThis.fetch });
    const error = await registrar.discard({ registrationId: "BU1", endUserId: "IT1", addressId: "AD1", documentIds: ["RD1"] }).catch((caught: unknown) => caught);
    expect(isRegistrationDiscardError(error)).toBe(true);
    expect((error as { failed: number }).failed).toBe(1);
    expect(deleted).toHaveLength(4);
  });

  it("deletes a registration whose objects are all gone already without an error", async () => {
    const fetch = async () => new Response(JSON.stringify({ code: 20404 }), { status: 404 });
    const registrar = createTwilioRegistrar({ accountSid: "AC1", authToken: "token", fetch: fetch as typeof globalThis.fetch });
    await expect(registrar.discard({ registrationId: "BU1", endUserId: "IT1", addressId: "AD1", documentIds: ["RD1"] })).resolves.toBeUndefined();
  });
});
