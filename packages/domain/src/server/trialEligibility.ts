import { disposableEmailBlocklistSet } from "disposable-email-domains-js";
import { isBlockedCountry, SANCTIONED_COUNTRIES } from "@lobbystack/shared";

import { countryCodeForTimezone } from "./phoneNumberMarket";

// A free trial number is once per person, and a verified mobile is what used
// to prove that. Without the text, a clean network and a real email address
// are the evidence instead. Disposable inbox services hand out addresses
// anyone can make in a minute, so a trial claimed with one is refused rather
// than texted. The list is the community-kept disposable-email-domains list,
// which Dependabot keeps current; these are the ones it lacks that trial
// claims used, or that the hand-kept list before it refused.
const EXTRA_DISPOSABLE_DOMAINS = [
  "33mail.com",
  "burnermail.io",
  "fake-mail.net",
  "luxusmail.org",
  "spamgourmet.com",
  "tempmail.com",
  "tempomailusa.com",
  "throwaway.email",
] as const;

const extraDisposableDomains = new Set<string>(EXTRA_DISPOSABLE_DOMAINS);

/** Whether the domain, or a domain it is a subdomain of, hands out disposable inboxes. */
export function isDisposableDomain(value: string): boolean {
  const domain = value.trim().toLowerCase().replace(/\.+$/, "");
  if (!domain) return false;
  const listed = disposableEmailBlocklistSet();
  const parts = domain.split(".");
  // Every suffix with at least two labels: inbox.mailinator.com, then mailinator.com.
  for (let index = 0; index < parts.length - 1; index += 1) {
    const suffix = parts.slice(index).join(".");
    if (listed.has(suffix) || extraDisposableDomains.has(suffix)) return true;
  }
  return false;
}

/**
 * Whether a trial may not use this address: a disposable inbox, or one of its
 * subdomains. Sign-up still accepts the address; only the free trial refuses it.
 */
export function isDisposableTrialEmail(email: string): boolean {
  const at = email.lastIndexOf("@");
  return at >= 0 && isDisposableDomain(email.slice(at + 1));
}

/**
 * Whether a business website points at a disposable inbox service, as when
 * someone enters the inbox's site to get through the website step. The
 * website itself is kept; only the free trial refuses it. False without a
 * website or for one that doesn't parse.
 */
export function isDisposableTrialWebsite(websiteUrl: string | null | undefined): boolean {
  const value = websiteUrl?.trim();
  if (!value) return false;
  try {
    const url = new URL(/^[a-z][a-z\d+\-.]*:\/\//i.test(value) ? value : `https://${value}`);
    return isDisposableDomain(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Whether the person's email or the business's website rules out the free
 * trial number: either one on a disposable inbox service.
 */
export function isDisposableTrialIdentity(input: { email: string; websiteUrl?: string | null | undefined }): boolean {
  return isDisposableTrialEmail(input.email) || isDisposableTrialWebsite(input.websiteUrl);
}

// Cloudflare's country for an unknown address, and for Tor. Neither says
// where the person is, so neither can stand in for a verified mobile.
const UNTRUSTED_IP_COUNTRIES = new Set(["XX", "T1"]);

/** Whether `cf-ipcountry` names a country the edge could place the person in. */
export function isTrustedTrialIpCountry(value: string | null | undefined): boolean {
  const country = value?.trim().toUpperCase() ?? "";
  return /^[A-Z]{2}$/.test(country) && !UNTRUSTED_IP_COUNTRIES.has(country);
}

/**
 * The trusted `cf-ipcountry`, uppercased, or null. Null covers both a
 * deployment that supplies no country, because it doesn't trust the client
 * address headers (see trustedClientCountry in the admin app), and the
 * codes Cloudflare uses when it can't place the person.
 */
export function trustedTrialIpCountry(value: string | null | undefined): string | null {
  return isTrustedTrialIpCountry(value) ? value!.trim().toUpperCase() : null;
}

// US territories Cloudflare reports as countries of their own. Their phone
// numbers are US numbers, so a trial there gets one. Puerto Rico keeps its own
// trial numbers.
const US_NUMBER_TERRITORIES = new Set(["VI", "GU", "AS", "MP"]);

/**
 * The country whose trial number suits someone browsing from `ipCountry`: the
 * trusted country itself, or the US for a US territory without numbers of its
 * own. Null when the deployment trusts no country or the edge couldn't place
 * the person.
 */
export function trialNumberCountryForIp(ipCountry: string | null | undefined): string | null {
  const country = trustedTrialIpCountry(ipCountry);
  return country && US_NUMBER_TERRITORIES.has(country) ? "US" : country;
}

/**
 * The country the browser's time zone puts the person in, as numbers go by
 * it: the zone's country, or the US for a US territory without numbers of its
 * own. Null without a zone, or for one with no country, such as UTC. The
 * dashboard offers numbers only in this country.
 */
export function browserNumberCountry(timezone: string | null | undefined): string | null {
  const country = countryCodeForTimezone(timezone) ?? null;
  return country && US_NUMBER_TERRITORIES.has(country) ? "US" : country;
}

/**
 * Whether a host trial number in `numberCountry` suits someone browsing from
 * `ipCountry`: a free trial number is for the country the person is in. With
 * no trusted country there is nothing to compare, so it passes, which keeps
 * self-hosted and untrusted-edge deployments working as before; the network
 * rules in trialNeedsPhoneVerification still apply to those.
 */
export function trialCountryMatches(ipCountry: string | null | undefined, numberCountry: string): boolean {
  const country = trialNumberCountryForIp(ipCountry);
  return country === null || country === numberCountry.trim().toUpperCase();
}

// Countries under comprehensive US sanctions. Nobody browsing from one gets a
// phone number from the dashboard, paid or free.
const RESTRICTED_NUMBER_COUNTRIES = SANCTIONED_COUNTRIES;

/** Whether `cf-ipcountry` places the person in a country we can't sell phone numbers to. */
export function isRestrictedNumberIpCountry(value: string | null | undefined): boolean {
  const country = trustedTrialIpCountry(value);
  return country !== null && RESTRICTED_NUMBER_COUNTRIES.has(country);
}

/** Whether the browser's time zone is in a country the dashboard gives no account or number to (BLOCKED_COUNTRIES). */
export function isBlockedBrowserTimezone(timezone: string | null | undefined): boolean {
  return isBlockedCountry(countryCodeForTimezone(timezone));
}

/**
 * Whether a dashboard request gets no number at all: from a sanctioned
 * network, on any deployment, or, for a business on the hosted cloud
 * (`cloud`), from a browser in a blocked country. A self-hosted install buys
 * numbers from its own carrier account, so the blocked list isn't its.
 */
export function isRestrictedNumberRequest(input: { ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined; cloud: boolean }): boolean {
  return isRestrictedNumberIpCountry(input.ipCountry) || (input.cloud && isBlockedBrowserTimezone(input.browserTimezone));
}

/** Why the request's country rules out a number or the host's free trial. */
export type NumberCountryRefusal = "number_country_restricted" | "trial_country_mismatch";

/**
 * Why the request's country rules out the host's free trial number, or null
 * when it doesn't. The number step's outlook, the trial state Home reads, and
 * the number search all go by it, so they agree. A sanctioned country gets no
 * number at all. Otherwise a trusted country must have trial numbers, and a
 * verified mobile's number, which follows the mobile, must be in it. A mobile
 * outside the trial countries is left to the paid-plan rule.
 */
export function hostTrialCountryRefusal(input: { ipCountry: string | null | undefined; verifiedCountry: string | null; trialCountries: readonly string[] }): NumberCountryRefusal | null {
  if (isRestrictedNumberIpCountry(input.ipCountry)) return "number_country_restricted";
  const country = trialNumberCountryForIp(input.ipCountry);
  if (country === null) return null;
  if (input.verifiedCountry !== null) return input.trialCountries.includes(input.verifiedCountry) && country !== input.verifiedCountry ? "trial_country_mismatch" : null;
  return input.trialCountries.includes(country) ? null : "trial_country_mismatch";
}

/**
 * Whether the network and the browser disagree about the country the person
 * is in: `cf-ipcountry` names one (the US for a US territory) and the
 * browser's time zone another. A network that moves between countries on
 * every reload, as some VPNs do, rarely matches the zone. Without either
 * signal there's nothing to compare.
 */
export function trialSignalsDisagree(input: { ipCountry?: string | null | undefined; browserTimezone?: string | null | undefined }): boolean {
  const network = trialNumberCountryForIp(input.ipCountry);
  const browser = browserNumberCountry(input.browserTimezone);
  return network !== null && browser !== null && network !== browser;
}

export type TrialNetworkSignals = {
  /** The HMAC the dashboard stores for the caller's network, or null without a trusted address. */
  ipHash?: string | null | undefined;
  /** `cf-ipcountry`, which the deployment trusts only when it trusts the client IP header too. */
  ipCountry?: string | null | undefined;
  /** Whether this network started a trial in the last 30 days, as app.number_trial_ip_used answers. */
  networkTrialStarted?: boolean;
  /** The dashboard's browser time zone, a second opinion on the country. */
  browserTimezone?: string | null | undefined;
};

/**
 * Whether claiming a trial needs a verified mobile first. A free trial number
 * normally needs no text: a verified email, a real inbox and the quotas are
 * enough. The mobile comes back as proof when the network can't identify the
 * caller (no trusted address, no usable country), when the browser's time
 * zone puts the person in another country than the network does, or when the
 * network already started a trial in the last 30 days. The public API passes
 * no signals and always verifies.
 */
export function trialNeedsPhoneVerification(input: TrialNetworkSignals): boolean {
  if (!input.ipHash) return true;
  if (!isTrustedTrialIpCountry(input.ipCountry)) return true;
  if (trialSignalsDisagree(input)) return true;
  return Boolean(input.networkTrialStarted);
}
