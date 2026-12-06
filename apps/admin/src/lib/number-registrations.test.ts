import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { RegistrationRequirements } from "@lobbystack/providers/telephony/numberRegistration";
import { readSelection, readSubmission } from "./number-registrations";

const requirements: RegistrationRequirements = {
  carrier: "twilio",
  countryCode: "FR",
  kind: "local",
  fields: [{ key: "business_registration_number", label: "Registration number", input: "text" }],
  documents: [{ key: "business_name_info", label: "Proof of business identity", types: [{ type: "commercial_registrar_excerpt", label: "Kbis" }] }],
  address: true,
  fileTypes: ["application/pdf", "image/jpeg", "image/png"],
};

function form(values: { businessName?: string; fields?: unknown; address?: unknown; file?: File | null; type?: string }): FormData {
  const data = new FormData();
  if (values.businessName !== undefined) data.set("businessName", values.businessName);
  data.set("fields", JSON.stringify(values.fields ?? {}));
  data.set("address", JSON.stringify(values.address ?? {}));
  if (values.file) data.set("document:business_name_info", values.file);
  if (values.type) data.set("documentType:business_name_info", values.type);
  return data;
}

const kbis = () => new File([new Uint8Array([37, 80, 68, 70])], "kbis.pdf", { type: "application/pdf" });

async function refusal(run: Promise<unknown>): Promise<{ status: number; body: unknown }> {
  const response = await run.then(() => { throw new Error("expected a refusal"); }, (error: unknown) => error as Response);
  return { status: response.status, body: await response.json() };
}

describe("readSubmission", () => {
  it("reads every field, the address and each document against the carrier's requirements", async () => {
    const submission = await readSubmission(form({ businessName: " Boulangerie Martin ", fields: { business_registration_number: "123456789", ignored: "x" }, address: { street: "12 rue de la Paix", city: "Paris", postalCode: "75002" }, file: kbis(), type: "commercial_registrar_excerpt" }), requirements, { label: "LobbyStack 1" });
    expect(submission).toMatchObject({ countryCode: "FR", kind: "local", label: "LobbyStack 1", businessName: "Boulangerie Martin", fields: { business_registration_number: "123456789" }, address: { street: "12 rue de la Paix", city: "Paris", postalCode: "75002", countryCode: "FR" } });
    expect(submission.fields).not.toHaveProperty("ignored");
    expect(submission.documents).toEqual([expect.objectContaining({ key: "business_name_info", type: "commercial_registrar_excerpt", file: expect.objectContaining({ name: "kbis.pdf", contentType: "application/pdf" }) })]);
  });

  it("names every missing field, address and document, without reading further", async () => {
    expect(await refusal(readSubmission(form({ fields: {} }), requirements, { label: "x" }))).toEqual({ status: 400, body: { error: "Check the highlighted fields and documents.", code: "registration_incomplete", fields: ["business_name", "business_registration_number", "address", "business_name_info"] } });
  });

  it("refuses a file of a type the carrier doesn't take, or a document type it doesn't accept", async () => {
    const valid = { businessName: "Martin", fields: { business_registration_number: "1" }, address: { street: "1", city: "Paris", postalCode: "75001" } };
    const gif = new File([new Uint8Array([71, 73, 70])], "kbis.gif", { type: "image/gif" });
    expect((await refusal(readSubmission(form({ ...valid, file: gif }), requirements, { label: "x" }))).body).toMatchObject({ fields: ["business_name_info"] });
    expect((await refusal(readSubmission(form({ ...valid, file: kbis(), type: "passport" }), requirements, { label: "x" }))).body).toMatchObject({ fields: ["business_name_info"] });
  });
});

describe("readSelection", () => {
  it("keeps a valid area and preferred number, and drops anything else", () => {
    expect(readSelection(JSON.stringify({ areaCode: "1", city: "Paris", preferredE164: "+33100000001", extra: true }))).toEqual({ areaCode: "1", city: "Paris", preferredE164: "+33100000001" });
    expect(readSelection(JSON.stringify({ areaCode: "abc", preferredE164: "0100000001" }))).toEqual({});
    expect(readSelection(null)).toEqual({});
  });
});
