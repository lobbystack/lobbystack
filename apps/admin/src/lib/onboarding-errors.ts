type Translate = (key: string) => string;

function getErrorText(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }

  return error instanceof Error ? error.message : "";
}

function includesAny(value: string, needles: string[]): boolean {
  const normalized = value.toLowerCase();
  return needles.some((needle) => normalized.includes(needle.toLowerCase()));
}

export function getSafeOnboardingErrorMessage(
  error: unknown,
  t: Translate,
  fallbackKey: string,
): string {
  const message = getErrorText(error);
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;

  if (code === "website_url_invalid") {
    return t("website.invalidUrl");
  }

  // A refusal never says why, so every refused phone gets the same line.
  const phoneErrors: Record<string, string> = {
    phone_not_accepted: "verifyPhone.errors.notAccepted",
    phone_number_invalid: "verifyPhone.errors.invalidNumber",
    verification_rate_limited: "verifyPhone.errors.rateLimited",
    verification_cooldown: "verifyPhone.errors.rateLimited",
  };
  if (typeof code === "string" && phoneErrors[code]) {
    return t(phoneErrors[code]);
  }

  if (includesAny(message, ["Too many workspaces"])) {
    return t("errors.tooManyBusinesses");
  }

  if (includesAny(message, ["Too many number searches"])) {
    return t("number.tooManySearches");
  }

  if (includesAny(message, ["no longer available", "number is unavailable"])) {
    return t("number.unavailable");
  }

  if (code === "number_offer_expired") {
    return t("number.offerExpired");
  }

  if (code === "number_claim_rate_limited" || code === "daily_claim_quota_reached" || code === "monthly_claim_quota_reached") {
    return t("number.claimRateLimited");
  }

  if (code === "number_country_unavailable") {
    return t("number.countryUnavailable");
  }

  if (code === "number_trial_unavailable") {
    return t("number.planRequired");
  }

  if (code === "partner_number_limit_reached") {
    return t("number.partnerTierRequired");
  }

  // A carrier couldn't take the request. The owner is told to try later, and nothing about why.
  if (code === "number_carrier_unavailable") {
    return t("number.carrierUnavailable");
  }

  // The deployment has no Twilio account, so no business here can get a number.
  if (code === "phone_numbers_unavailable") {
    return t("number.numbersUnavailable");
  }

  // No tier the partner could pay for would help, as on the cloud without tier billing.
  if (code === "partner_numbers_unavailable") {
    return t("number.partnerNumbersUnavailable");
  }

  if (includesAny(message, ["Trial accounts can only buy eligible trial numbers"])) {
    return t("number.trialAccountPurchaseLimit");
  }

  return t(fallbackKey);
}
