import { applyNumberRegistrationState, approvedNumberRegistration, dueNumberRegistrations, enqueueNumberRegistrationSync, failStaleNumberRegistrationSubmissions, numberRegistrationToSync, reserveRegisteredNumberClaim, type DomainContext } from "@lobbystack/domain";
import { isRegistrationDiscardError, isRegistrationMissingError, type CarrierRegistration } from "@lobbystack/providers/telephony/numberRegistration";
import type { Telephony } from "@lobbystack/providers/telephony/registry";

// A business's own registration with a carrier (docs/specs/international-numbers.md):
// read its review, and once the carrier approves, pick a number in the area
// the business chose and claim it under the registration.

type JobResult = { status: "completed" | "skipped"; entityId?: string } | { status: "deferred"; entityId: string; retryAt: Date };
type Carriers = Pick<Telephony, "forNumber">;

const WAITING_REFUSALS = new Set([
  "trial_already_used",
  "trial_device_limited",
  "phone_verification_required",
  "email_verification_required",
  "dedicated_number_requires_paid_plan",
  "number_claim_in_progress",
  "partner_number_limit_reached",
  "partner_numbers_unavailable",
  "number_claim_rate_limited",
  "daily_claim_quota_reached",
  "monthly_claim_quota_reached",
]);

/** How long the worker waits to search again when the carrier has no number in the area. */
export const REGISTERED_NUMBER_RETRY_MS = 6 * 60 * 60_000;

/** Reads the carrier's review of one registration and applies it. */
export async function syncNumberRegistration(domain: DomainContext, telephony: Carriers | undefined, input: { businessId: string; registrationId: string }): Promise<JobResult> {
  const open = await numberRegistrationToSync(domain, input);
  const registrar = open ? telephony?.forNumber(open.carrier)?.registrar : undefined;
  if (!open || !registrar) return { status: "skipped", entityId: input.registrationId };
  // A registration the carrier no longer has would fail every read, so it fails once and the reads stop.
  const state = await registrar.status({ registrationId: open.registrationId }).catch((error: unknown) => {
    if (isRegistrationMissingError(error)) return { status: "missing" as const };
    throw error;
  });
  const status = await applyNumberRegistrationState(domain, { ...input, state });
  return { status: status && status !== "in_review" ? "completed" : "skipped", entityId: input.registrationId };
}

/**
 * Queues a read of each of the business's registrations still in review, for
 * a carrier that sends no webhook or a webhook that never came, and fails a
 * submission cut off before it reached review, so the business drops off the sweep.
 */
export async function sweepNumberRegistrations(domain: DomainContext, input: { businessId: string }): Promise<JobResult> {
  const stale = await failStaleNumberRegistrationSubmissions(domain, input);
  const due = await dueNumberRegistrations(domain, input);
  for (const registrationId of due) await enqueueNumberRegistrationSync(domain, { businessId: input.businessId, registrationId });
  return { status: due.length || stale ? "completed" : "skipped", entityId: input.businessId };
}

/** How long the discard of a deleted business's registration waits before it tries again. */
export const REGISTRATION_DISCARD_RETRY_MS = 15 * 60_000;
/** How long it keeps trying before the job fails and the failure is reported. */
export const REGISTRATION_DISCARD_MAX_WAIT_MS = 24 * 60 * 60_000;

/**
 * Deletes a deleted business's registration at the carrier. Its number's
 * release runs as a job of its own, and a carrier refuses to delete a
 * registration a number still uses, so a refusal waits and tries again until
 * REGISTRATION_DISCARD_MAX_WAIT_MS after the job was queued. Past that the
 * error goes up, and the job's failure is reported.
 */
export async function discardNumberRegistration(registrar: { discard(input: CarrierRegistration): Promise<void> }, registration: CarrierRegistration, input: { queuedAtMs?: number | undefined; now?: Date }): Promise<JobResult> {
  const now = (input.now ?? new Date()).getTime();
  try {
    await registrar.discard(registration);
  } catch (error) {
    if (!isRegistrationDiscardError(error) || input.queuedAtMs === undefined || now - input.queuedAtMs >= REGISTRATION_DISCARD_MAX_WAIT_MS) throw error;
    return { status: "deferred", entityId: registration.registrationId, retryAt: new Date(now + REGISTRATION_DISCARD_RETRY_MS) };
  }
  return { status: "completed", entityId: registration.registrationId };
}

/**
 * Picks a number for an approved registration: the one the business preferred
 * if the carrier still has it, else the first in its area, else the first in
 * the country. Claims it, and phoneNumber.provision buys it under the
 * registration. With nothing on offer, tries again later.
 */
export async function purchaseRegisteredNumber(domain: DomainContext, telephony: Carriers | undefined, input: { businessId: string; registrationId: string; now?: Date }): Promise<JobResult> {
  const registration = await approvedNumberRegistration(domain, input);
  const inventory = registration ? telephony?.forNumber(registration.carrier)?.inventory : undefined;
  if (!registration || !inventory) return { status: "skipped", entityId: input.registrationId };
  const { countryCode, kind, selection } = registration;
  const area = { ...(selection.areaCode ? { areaCode: selection.areaCode } : {}), ...(selection.city ? { city: selection.city } : {}), ...(selection.regionCode ? { regionCode: selection.regionCode } : {}) };
  let offered = await inventory.listAvailablePhoneNumbers({ countryCode, kind, ...area, limit: 20 });
  if (!offered.length && Object.keys(area).length) offered = await inventory.listAvailablePhoneNumbers({ countryCode, kind, limit: 20 });
  const pick = offered.find((number) => number.phoneE164 === selection.preferredE164) ?? offered.find((number) => number.capabilities.voice);
  if (!pick) return { status: "deferred", entityId: input.registrationId, retryAt: new Date((input.now ?? new Date()).getTime() + REGISTERED_NUMBER_RETRY_MS) };
  try {
    const claimId = await reserveRegisteredNumberClaim(domain, { businessId: input.businessId, registration, e164: pick.phoneE164 });
    return { status: "completed", entityId: claimId };
  } catch (error) {
    // The business no longer qualifies, such as a trial used since or a plan that ended: the registration stays approved and buys once it does.
    // A refusal's reason, or its code when it has none.
    const { code, reason } = error as { code?: unknown; reason?: unknown };
    if (WAITING_REFUSALS.has(String(reason ?? code))) return { status: "deferred", entityId: input.registrationId, retryAt: new Date((input.now ?? new Date()).getTime() + REGISTERED_NUMBER_RETRY_MS) };
    throw error;
  }
}
