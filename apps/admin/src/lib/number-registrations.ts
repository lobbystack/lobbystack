import "server-only";

import { NextResponse } from "next/server";

import { NUMBER_REGISTRATION_KINDS, type NumberRegistrationSelection } from "@lobbystack/domain";
import { appBaseUrl } from "@lobbystack/providers/telephony/config";
import { MAX_REGISTRATION_DOCUMENTS, MAX_REGISTRATION_FILE_BYTES, REGISTRATION_FORM_BYTES, type NumberRegistrar, type RegistrationAddress, type RegistrationRequirements, type RegistrationSubmission } from "@lobbystack/providers/telephony/numberRegistration";
import type { CarrierId, NumberKind } from "@lobbystack/providers/telephony/types";

import { jsonError } from "./api-helpers";
import { getTelephony } from "./telephony";

// The dashboard's side of a business's own registration with a carrier: the
// form the carrier asks for today, and the submission read from a multipart
// request and sent on to the carrier without being stored. See
// docs/specs/international-numbers.md.

const REQUIREMENTS_TTL_MS = 24 * 60 * 60_000;
const requirementsCache = new Map<string, { at: number; value: RegistrationRequirements }>();

/** The carrier that sells numbers in the country, with its registrar. */
export function registrarFor(countryCode: string): { carrier: CarrierId; registrar: NumberRegistrar; kind: NumberKind } {
  const country = countryCode.toUpperCase();
  const kind = NUMBER_REGISTRATION_KINDS[country];
  const telephony = getTelephony();
  const carrier = telephony.numbersCarrier(country);
  const registrar = telephony.carriers[carrier]?.registrar;
  if (!kind || !registrar) throw jsonError("Phone numbers aren't available for this workspace in this country.", 409, "number_registration_unavailable");
  return { carrier, registrar, kind };
}

/** The carrier's requirements, read at most once a day per country and kind. */
export async function registrationRequirements(countryCode: string): Promise<RegistrationRequirements> {
  const { carrier, registrar, kind } = registrarFor(countryCode);
  const key = `${carrier}:${countryCode.toUpperCase()}:${kind}`;
  const cached = requirementsCache.get(key);
  if (cached && Date.now() - cached.at < REQUIREMENTS_TTL_MS) return cached.value;
  const value = await registrar.requirements({ countryCode, kind });
  requirementsCache.set(key, { at: Date.now(), value });
  return value;
}

/** Where Twilio reports the bundle's status. The query names the registration; the signature proves Twilio sent it. */
export function registrationStatusCallbackUrl(input: { businessId: string; registrationId: string }): string {
  const url = new URL(`${appBaseUrl(process.env)}/api/webhooks/twilio/regulatory`);
  url.searchParams.set("businessId", input.businessId);
  url.searchParams.set("registrationId", input.registrationId);
  return url.toString();
}

const MAX_VALUE_LENGTH = 500;

/** A refusal that names the fields and documents to fix, by the carrier's keys. */
export function registrationFieldsError(status: number, code: string, fields: string[]): NextResponse {
  return NextResponse.json({ error: "Check the highlighted fields and documents.", code, fields }, { status });
}

function text(value: FormDataEntryValue | null): string {
  return typeof value === "string" ? value.trim() : "";
}

function jsonObject(value: FormDataEntryValue | null): Record<string, unknown> {
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    throw jsonError("Invalid registration.", 400, "invalid_request");
  }
}

function shortString(value: unknown, pattern?: RegExp): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || (pattern && !pattern.test(trimmed))) return undefined;
  return trimmed;
}

export function readSelection(value: FormDataEntryValue | null): NumberRegistrationSelection {
  const raw = jsonObject(value);
  const areaCode = shortString(raw.areaCode, /^\d{1,6}$/);
  const city = shortString(raw.city);
  const regionCode = shortString(raw.regionCode);
  const preferredE164 = shortString(raw.preferredE164, /^\+[1-9]\d{7,14}$/);
  return { ...(areaCode ? { areaCode } : {}), ...(city ? { city } : {}), ...(regionCode ? { regionCode } : {}), ...(preferredE164 ? { preferredE164 } : {}) };
}

/**
 * Reads a submission against the carrier's requirements: every field, the
 * address when the carrier wants one, and one file of an accepted type for
 * each document. Throws registration_incomplete with the missing keys.
 */
export async function readSubmission(form: FormData, requirements: RegistrationRequirements, input: { label: string; statusCallbackUrl?: string | undefined }): Promise<RegistrationSubmission> {
  const missing: string[] = [];
  const businessName = text(form.get("businessName"));
  if (!businessName || businessName.length > MAX_VALUE_LENGTH) missing.push("business_name");
  const rawFields = jsonObject(form.get("fields"));
  const fields: Record<string, string> = {};
  for (const field of requirements.fields) {
    const value = typeof rawFields[field.key] === "string" ? (rawFields[field.key] as string).trim() : "";
    if (!value || value.length > MAX_VALUE_LENGTH) missing.push(field.key);
    else fields[field.key] = value;
  }
  let address: RegistrationAddress | undefined;
  if (requirements.address) {
    const raw = jsonObject(form.get("address"));
    const part = (key: string) => typeof raw[key] === "string" && (raw[key] as string).trim().length <= MAX_VALUE_LENGTH ? (raw[key] as string).trim() : "";
    const street = part("street"); const city = part("city"); const postalCode = part("postalCode"); const region = part("region");
    if (!street || !city || !postalCode) missing.push("address");
    else address = { street, city, postalCode, countryCode: requirements.countryCode, ...(region ? { region } : {}) };
  }
  const documents: RegistrationSubmission["documents"] = [];
  for (const document of requirements.documents) {
    const file = form.get(`document:${document.key}`);
    const type = text(form.get(`documentType:${document.key}`)) || document.types[0]?.type || "";
    if (!(file instanceof File) || file.size === 0 || file.size > MAX_REGISTRATION_FILE_BYTES || !requirements.fileTypes.includes(file.type) || !document.types.some((accepted) => accepted.type === type)) {
      missing.push(document.key);
      continue;
    }
    documents.push({ key: document.key, type, file: { name: file.name.slice(0, 120) || "document", contentType: file.type, bytes: new Uint8Array(await file.arrayBuffer()) } });
  }
  if (missing.length) throw registrationFieldsError(400, "registration_incomplete", missing);
  return { countryCode: requirements.countryCode, kind: requirements.kind, label: input.label, businessName, fields, ...(address ? { address } : {}), documents, ...(input.statusCallbackUrl ? { statusCallbackUrl: input.statusCallbackUrl } : {}) };
}

/**
 * The largest submission the route reads: every document at its limit, plus
 * the form, up to MAX_REGISTRATION_BODY_BYTES, which the proxy buffers whole.
 */
export function maxSubmissionBytes(requirements: RegistrationRequirements): number {
  return Math.min(requirements.documents.length, MAX_REGISTRATION_DOCUMENTS) * MAX_REGISTRATION_FILE_BYTES + REGISTRATION_FORM_BYTES;
}
