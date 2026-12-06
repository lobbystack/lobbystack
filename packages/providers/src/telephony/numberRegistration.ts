import type { CarrierId, NumberKind } from "./types";

// A business's own registration with a carrier, for countries whose regulator
// wants the business that answers a number on the paperwork: Twilio's
// regulatory bundle or Telnyx's requirement group. The carrier's own form is
// read at form time, so the dashboard asks for what the carrier asks for
// today. See docs/specs/international-numbers.md.

export type RegistrationInput = "text" | "email" | "url" | "date";

/** A value the business types, keyed as the carrier names it. */
export type RegistrationField = { key: string; label: string; description?: string; input: RegistrationInput };

/** A file the business uploads, as one of the document types the carrier accepts for it. */
export type RegistrationDocument = { key: string; label: string; description?: string; types: Array<{ type: string; label: string }> };

export type RegistrationRequirements = {
  carrier: CarrierId;
  countryCode: string;
  kind: NumberKind;
  fields: RegistrationField[];
  documents: RegistrationDocument[];
  /** Whether the carrier wants the business's street address in the country. */
  address: boolean;
  /** The file types the carrier takes. */
  fileTypes: string[];
};

export type RegistrationAddress = { street: string; city: string; region?: string | undefined; postalCode: string; countryCode: string };

export type RegistrationFile = { name: string; contentType: string; bytes: Uint8Array };

export type RegistrationSubmission = {
  countryCode: string;
  kind: NumberKind;
  /** A name for the carrier's objects, with no personal data. */
  label: string;
  businessName: string;
  fields: Record<string, string>;
  address?: RegistrationAddress | undefined;
  documents: Array<{ key: string; type: string; file: RegistrationFile }>;
  /** Where the carrier reports status changes, for a carrier that does. */
  statusCallbackUrl?: string | undefined;
};

/** The carrier's IDs for what a submission created. LobbyStack keeps these and nothing else. */
export type CarrierRegistration = { registrationId: string; endUserId?: string | undefined; addressId?: string | undefined; documentIds: string[] };

export type CarrierRegistrationStatus = "in_review" | "approved" | "rejected";

/** `flagged` names the fields and documents the carrier rejected, by their requirement keys. */
export type RegistrationState = { status: CarrierRegistrationStatus; reason?: string | undefined; flagged: string[] };

/** The carrier checked the submission before review and found items missing or wrong. */
export class RegistrationInvalidError extends Error {
  readonly flagged: string[];
  constructor(flagged: string[], cause?: unknown) {
    super(`The carrier flagged ${flagged.length ? flagged.join(", ") : "the registration"}.`, cause === undefined ? undefined : { cause });
    this.name = "RegistrationInvalidError";
    this.flagged = flagged;
  }
}

export function isRegistrationInvalidError(error: unknown): error is RegistrationInvalidError {
  return error instanceof RegistrationInvalidError || (error instanceof Error && error.name === "RegistrationInvalidError");
}

/** Creates, submits and reads a business's registration with one carrier. */
export interface NumberRegistrar {
  readonly carrier: CarrierId;
  requirements(input: { countryCode: string; kind: NumberKind }): Promise<RegistrationRequirements>;
  /** Creates every object the registration needs and submits it for review. Throws RegistrationInvalidError when the carrier's check fails, after deleting what it created. */
  submit(input: RegistrationSubmission): Promise<CarrierRegistration>;
  status(input: { registrationId: string }): Promise<RegistrationState>;
  /** Deletes what a registration created at the carrier. Best effort: an object already gone is skipped. */
  discard(input: CarrierRegistration): Promise<void>;
}

export const MAX_REGISTRATION_FILE_BYTES = 10 * 1024 * 1024;
/** How many documents' worth of bytes one submission may carry, whatever the carrier asks for. */
export const MAX_REGISTRATION_DOCUMENTS = 4;
/** Room for the form's fields, address and multipart framing next to the files. */
export const REGISTRATION_FORM_BYTES = 256 * 1024;
/**
 * The largest submission body the dashboard accepts. Next's proxy buffers a
 * request body only up to experimental.proxyClientMaxBodySize, and
 * apps/admin/next.config.ts sets that from this so a submission reaches its
 * route whole.
 */
export const MAX_REGISTRATION_BODY_BYTES = MAX_REGISTRATION_DOCUMENTS * MAX_REGISTRATION_FILE_BYTES + REGISTRATION_FORM_BYTES;
export const REGISTRATION_FILE_TYPES = ["application/pdf", "image/jpeg", "image/png"];

/** How a field's input reads from its key. */
export function registrationInput(key: string): RegistrationInput {
  if (/email/i.test(key)) return "email";
  if (/website|url/i.test(key)) return "url";
  if (/date/i.test(key)) return "date";
  return "text";
}

/** Runs each cleanup and ignores its failure, so one missing object doesn't stop the rest. */
export async function settleAll(steps: Array<() => Promise<unknown>>): Promise<void> {
  await Promise.all(steps.map(async (step) => { try { await step(); } catch { /* already gone */ } }));
}
