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
  /** Throws RegistrationMissingError when the carrier has no such registration. */
  status(input: { registrationId: string }): Promise<RegistrationState>;
  /** Deletes what a registration created at the carrier. An object already gone is skipped; any other failure throws RegistrationDiscardError once the rest are tried. */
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

/** The carrier has no registration by this ID, such as one deleted at the carrier by hand. */
export class RegistrationMissingError extends Error {
  readonly registrationId: string;
  constructor(registrationId: string, cause?: unknown) {
    super(`The carrier has no registration ${registrationId}.`, cause === undefined ? undefined : { cause });
    this.name = "RegistrationMissingError";
    this.registrationId = registrationId;
  }
}

export function isRegistrationMissingError(error: unknown): error is RegistrationMissingError {
  return error instanceof RegistrationMissingError || (error instanceof Error && error.name === "RegistrationMissingError");
}

/** Some of a registration's objects are still at the carrier, such as a bundle a number still uses. `failed` counts them. */
export class RegistrationDiscardError extends Error {
  readonly failed: number;
  constructor(failed: number, cause?: unknown) {
    super(`The carrier kept ${failed} of the registration's objects.`, cause === undefined ? undefined : { cause });
    this.name = "RegistrationDiscardError";
    this.failed = failed;
  }
}

export function isRegistrationDiscardError(error: unknown): error is RegistrationDiscardError {
  return error instanceof RegistrationDiscardError || (error instanceof Error && error.name === "RegistrationDiscardError");
}

/**
 * Runs each cleanup, so one failure doesn't stop the rest. An object the
 * carrier no longer has counts as deleted. Returns the other failures.
 */
export async function settleAll(steps: Array<() => Promise<unknown>>, gone: (error: unknown) => boolean): Promise<unknown[]> {
  const failures: unknown[] = [];
  await Promise.all(steps.map(async (step) => {
    try {
      await step();
    } catch (error) {
      if (!gone(error)) failures.push(error);
    }
  }));
  return failures;
}

/** Throws RegistrationDiscardError when any cleanup failed. */
export function throwDiscardFailures(failures: unknown[]): void {
  if (failures.length) throw new RegistrationDiscardError(failures.length, failures[0]);
}

/**
 * How long a registration's carrier calls may take. One call gets 15 seconds,
 * as other provider calls do, and a document upload, up to 10 MB, a minute.
 * A whole submission stops at four minutes, well before the sweep fails a
 * registration still submitting after ten.
 */
export type RegistrationTimeouts = { requestMs: number; uploadMs: number; submitMs: number };

export const REGISTRATION_TIMEOUTS: RegistrationTimeouts = { requestMs: 15_000, uploadMs: 60_000, submitMs: 4 * 60_000 };

/** A signal for one carrier call: its own limit, and the submission's deadline when there is one. */
export function registrationSignal(timeoutMs: number, deadline?: AbortSignal): AbortSignal {
  const own = AbortSignal.timeout(timeoutMs);
  return deadline ? AbortSignal.any([own, deadline]) : own;
}

/** The carrier didn't answer in time. The route answers 504 and the submission's objects are discarded. */
export class RegistrationTimeoutError extends Error {
  readonly status = 504;
  readonly code = "carrier_timeout";
  constructor(carrier: string, cause?: unknown) {
    super(`${carrier} didn't answer the registration in time.`, cause === undefined ? undefined : { cause });
    this.name = "RegistrationTimeoutError";
  }
}

export function isRegistrationTimeoutError(error: unknown): error is RegistrationTimeoutError {
  return error instanceof RegistrationTimeoutError || (error instanceof Error && error.name === "RegistrationTimeoutError");
}

/** An aborted fetch rejects with a TimeoutError or an AbortError; either becomes RegistrationTimeoutError. */
export function asRegistrationTimeout(error: unknown, carrier: string): unknown {
  const name = error && typeof error === "object" ? (error as { name?: unknown }).name : undefined;
  return name === "TimeoutError" || name === "AbortError" ? new RegistrationTimeoutError(carrier, error) : error;
}
