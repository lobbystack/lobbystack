import { describe, expect, it } from "vitest";

import { isRegistrationDiscardError, isRegistrationInvalidError, isRegistrationMissingError, isRegistrationTimeoutError } from "../telephony/numberRegistration";
import { TelnyxClient } from "./telnyxClient";
import { createTelnyxRegistrar, telnyxRequirements } from "./telnyxRegistrar";

const spain = {
  requirements_types: [
    { id: "rt-cif", name: "CIF", type: "textual" },
    { id: "rt-address", name: "Address", type: "address" },
    { id: "rt-registration", name: "Company registration certificate", type: "document" },
  ],
};

function fakeTelnyx(groupStatus = "pending-approval", hang?: string) {
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> | undefined; signal: AbortSignal | undefined }> = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.push({ method, path: url.pathname.replace(/^\/v2/, ""), body, signal: init?.signal ?? undefined });
    // Never answers: rejects when the request's signal aborts, as fetch does.
    if (hang && method === "POST" && url.pathname.endsWith(hang)) return await new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (url.pathname.endsWith("/requirements")) return json(200, { data: [spain] });
    if (url.pathname.endsWith("/addresses")) return json(200, { data: { id: "1293384261075731499" } });
    if (url.pathname.endsWith("/documents")) return json(200, { data: { id: "6a09cdc3-8948-47f0-aa62-74ac943d6c58" } });
    if (url.pathname.endsWith("/requirement_groups") && method === "POST") return json(200, { id: "group-1", status: "unapproved" });
    if (url.pathname.endsWith("/submit_for_approval")) return json(200, { id: "group-1", status: "pending-approval" });
    if (url.pathname.endsWith("/requirement_groups/group-1") && method === "GET") return json(200, { id: "group-1", status: groupStatus, regulatory_requirements: [{ requirement_id: "rt-registration", status: "declined" }, { requirement_id: "rt-cif", status: "approved" }] });
    return json(200, {});
  };
  return { calls, client: new TelnyxClient({ apiKey: "key", fetch: fetch as typeof globalThis.fetch }) };
}

const submission = {
  countryCode: "ES",
  kind: "local" as const,
  label: "LobbyStack registration-1",
  businessName: "Panadería Ruiz",
  fields: { "rt-cif": "B12345678", first_name: "Lucía", last_name: "Ruiz" },
  address: { street: "Calle Mayor 1", city: "Madrid", postalCode: "28013", countryCode: "ES" },
  documents: [{ key: "rt-registration", type: "rt-registration", file: { name: "registro.pdf", contentType: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70]) } }],
};

describe("telnyxRequirements", () => {
  it("asks for textual requirements as fields, documents as files, and a person's name with the address", () => {
    const requirements = telnyxRequirements(spain, { countryCode: "es", kind: "local" });
    expect(requirements.fields.map((field) => field.key)).toEqual(["rt-cif", "first_name", "last_name"]);
    expect(requirements.documents).toEqual([{ key: "rt-registration", label: "Company registration certificate", types: [{ type: "rt-registration", label: "Company registration certificate" }] }]);
    expect(requirements).toMatchObject({ carrier: "telnyx", countryCode: "ES", address: true });
  });

  it("takes only PDF files in Italy", () => {
    expect(telnyxRequirements(spain, { countryCode: "IT", kind: "local" }).fileTypes).toEqual(["application/pdf"]);
  });
});

describe("createTelnyxRegistrar", () => {
  it("creates the address and documents, the requirement group with their IDs, and submits it", async () => {
    const telnyx = fakeTelnyx();
    const created = await createTelnyxRegistrar(telnyx.client).submit(submission);
    expect(created).toEqual({ registrationId: "group-1", addressId: "1293384261075731499", documentIds: ["6a09cdc3-8948-47f0-aa62-74ac943d6c58"] });
    const group = telnyx.calls.find((call) => call.path === "/requirement_groups" && call.method === "POST")!.body!;
    expect(group).toMatchObject({ country_code: "ES", phone_number_type: "local", action: "ordering" });
    expect(group.regulatory_requirements).toEqual([
      { requirement_id: "rt-cif", field_value: "B12345678" },
      { requirement_id: "rt-address", field_value: "1293384261075731499" },
      { requirement_id: "rt-registration", field_value: "6a09cdc3-8948-47f0-aa62-74ac943d6c58" },
    ]);
    expect(telnyx.calls.at(-1)!.path).toBe("/requirement_groups/group-1/submit_for_approval");
  });

  it("deletes what it created when a requirement is missing, and names it", async () => {
    const telnyx = fakeTelnyx();
    const error = await createTelnyxRegistrar(telnyx.client).submit({ ...submission, documents: [] }).catch((caught: unknown) => caught);
    expect(isRegistrationInvalidError(error)).toBe(true);
    expect((error as { flagged: string[] }).flagged).toEqual(["rt-registration"]);
    expect(telnyx.calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/addresses/1293384261075731499"]);
  });

  it.each([["approved", "approved"], ["pending-approval", "in_review"], ["declined", "rejected"]])("reads a group in %s as %s", async (groupStatus, status) => {
    const state = await createTelnyxRegistrar(fakeTelnyx(groupStatus).client).status({ registrationId: "group-1" });
    expect(state.status).toBe(status);
    if (status === "rejected") expect(state.flagged).toEqual(["rt-registration"]);
  });

  it("stops an upload Telnyx doesn't answer, deletes the address it created, and fails with a timeout", async () => {
    const telnyx = fakeTelnyx("pending-approval", "/documents");
    const error = await createTelnyxRegistrar(telnyx.client, { requestMs: 5_000, uploadMs: 20, submitMs: 10_000 }).submit(submission).catch((caught: unknown) => caught);
    expect(isRegistrationTimeoutError(error)).toBe(true);
    expect(error).toMatchObject({ status: 504, code: "carrier_timeout" });
    expect(telnyx.calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/addresses/1293384261075731499"]);
    expect(telnyx.calls.some((call) => call.path === "/requirement_groups")).toBe(false);
    expect(telnyx.calls.every((call) => call.signal instanceof AbortSignal)).toBe(true);
  });

  it("reads a group Telnyx no longer has as missing", async () => {
    const fetch = async () => new Response(JSON.stringify({ errors: [{ code: "10005", title: "Resource not found" }] }), { status: 404, headers: { "content-type": "application/json" } });
    const error = await createTelnyxRegistrar(new TelnyxClient({ apiKey: "key", fetch: fetch as typeof globalThis.fetch })).status({ registrationId: "group-1" }).catch((caught: unknown) => caught);
    expect(isRegistrationMissingError(error)).toBe(true);
  });

  it("fails on a 404 that isn't Telnyx's resource-not-found error, so the job tries again", async () => {
    const answers = [
      new Response("<html><body>Not Found</body></html>", { status: 404, headers: { "content-type": "text/html" } }),
      new Response(JSON.stringify({ message: "no route" }), { status: 404, headers: { "content-type": "application/json" } }),
      new Response(JSON.stringify({ errors: [{ code: "10007", title: "Unexpected error" }] }), { status: 404, headers: { "content-type": "application/json" } }),
    ];
    for (const answer of answers) {
      const fetch = async () => answer;
      const error = await createTelnyxRegistrar(new TelnyxClient({ apiKey: "key", fetch: fetch as typeof globalThis.fetch })).status({ registrationId: "group-1" }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(isRegistrationMissingError(error)).toBe(false);
    }
  });

  it("keeps a document a proxy's 404 says nothing about among the cleanup's failures", async () => {
    const fetch = async (input: string | URL | Request) => new URL(String(input)).pathname.includes("/documents/")
      ? new Response("<html>Not Found</html>", { status: 404, headers: { "content-type": "text/html" } })
      : new Response(null, { status: 204 });
    const error = await createTelnyxRegistrar(new TelnyxClient({ apiKey: "key", fetch: fetch as typeof globalThis.fetch })).discard({ registrationId: "group-1", documentIds: ["document-1"] }).catch((caught: unknown) => caught);
    expect(isRegistrationDiscardError(error)).toBe(true);
    expect((error as { failed: number }).failed).toBe(1);
  });

  it("deletes the documents and address even when the group can't go, and reports the group", async () => {
    const deleted: string[] = [];
    const fetch = async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      deleted.push(path);
      if (path.includes("/requirement_groups/")) return new Response(JSON.stringify({ errors: [{ code: "10015", title: "In use" }] }), { status: 422, headers: { "content-type": "application/json" } });
      if (path.includes("/documents/")) return new Response(JSON.stringify({ errors: [{ code: "10005" }] }), { status: 404, headers: { "content-type": "application/json" } });
      return new Response(null, { status: 204 });
    };
    const registrar = createTelnyxRegistrar(new TelnyxClient({ apiKey: "key", fetch: fetch as typeof globalThis.fetch }));
    const error = await registrar.discard({ registrationId: "group-1", addressId: "address-1", documentIds: ["document-1"] }).catch((caught: unknown) => caught);
    expect(isRegistrationDiscardError(error)).toBe(true);
    expect((error as { failed: number }).failed).toBe(1);
    expect(deleted).toHaveLength(3);
  });
});
