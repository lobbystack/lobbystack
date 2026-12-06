/**
 * The refusals a caller sees for the number and phone checks. A refusal never
 * says why: the dashboard, the API and its errors show one of these three
 * codes and messages, and only server logs and telemetry keep the reason.
 *
 * number_trial_unavailable: no free trial number, so the caller sees the plans.
 * number_country_unavailable: no number here, on any plan.
 * phone_not_accepted: the phone step won't verify this phone.
 */
export const publicRefusals = {
  number_trial_unavailable: { status: 409, message: "To get a number, choose a plan." },
  number_country_unavailable: { status: 403, message: "Phone numbers aren't available." },
  phone_not_accepted: { status: 422, message: "This number can't be verified. Try another one." },
} as const;

export type PublicRefusalCode = keyof typeof publicRefusals;

/** The reasons each public refusal stands for. */
const reasons: Record<string, PublicRefusalCode> = {
  // A trial the workspace, the person, their phone, network or device already used, the request's country, or sightings that disagree.
  trial_already_used: "number_trial_unavailable",
  trial_ip_limited: "number_trial_unavailable",
  trial_device_limited: "number_trial_unavailable",
  trial_not_available: "number_trial_unavailable",
  trial_country_mismatch: "number_trial_unavailable",
  // A blocked country, one we sell no numbers in, a time zone that names no country, or another country than the account's first.
  number_country_restricted: "number_country_unavailable",
  number_country_unavailable: "number_country_unavailable",
  number_country_unknown: "number_country_unavailable",
  number_country_mismatch: "number_country_unavailable",
  // An internet number, a landline, another country than the number's, or a phone that already backed a trial.
  phone_voip_refused: "phone_not_accepted",
  phone_not_mobile: "phone_not_accepted",
  phone_country_mismatch: "phone_not_accepted",
  phone_country_unsupported: "phone_not_accepted",
  trial_phone_used: "phone_not_accepted",
  // No mobile verified for the trial yet.
  trial_phone_missing: "phone_not_accepted",
};

/** Every reason a neutral refusal stands for. */
export const neutralRefusalReasons: readonly string[] = Object.keys(reasons);

/** The public code for a refusal's reason, or null for a reason callers may see as it is. */
export function publicRefusalCode(reason: string | null | undefined): PublicRefusalCode | null {
  return reason && Object.hasOwn(reasons, reason) ? reasons[reason]! : null;
}

export type NeutralRefusal = Error & { status: number; code: PublicRefusalCode; reason: string };

/** The error a refused request throws: the public status, code and message, with the reason for logs and telemetry only. */
export function neutralRefusal(reason: string): NeutralRefusal {
  const code = publicRefusalCode(reason);
  if (!code) throw new Error(`No public refusal for ${reason}.`);
  const { status, message } = publicRefusals[code];
  return Object.assign(new Error(message), { status, code, reason });
}

/** The reason behind a refusal from neutralRefusal, or undefined for any other error. */
export function refusalReason(error: unknown): string | undefined {
  const reason = error && typeof error === "object" ? (error as { reason?: unknown }).reason : undefined;
  return typeof reason === "string" && publicRefusalCode(reason) ? reason : undefined;
}
