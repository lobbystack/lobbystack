import { describe, expect, it } from "vitest";

import { browserNumberCountry, hostTrialCountryRefusal, isDisposableTrialEmail, isDisposableTrialIdentity, isDisposableTrialWebsite, isRestrictedNumberIpCountry, isTrustedTrialIpCountry, trialCountryMatches, trialNeedsPhoneVerification, trialNumberCountryForIp, trustedTrialIpCountry } from "./trialEligibility";

describe("a trial's disposable email check", () => {
  it("refuses the listed domains and their subdomains, whatever the case", () => {
    expect(isDisposableTrialEmail("sam@mailinator.com")).toBe(true);
    expect(isDisposableTrialEmail("Sam@Mailinator.com")).toBe(true);
    expect(isDisposableTrialEmail("sam@inbox.mailinator.com")).toBe(true);
    expect(isDisposableTrialEmail("sam@yopmail.fr")).toBe(true);
    expect(isDisposableTrialEmail("sam@trashmail.com.")).toBe(true);
  });

  it("accepts a real business address, including one that only looks like a listed domain", () => {
    expect(isDisposableTrialEmail("sam@acmedental.ca")).toBe(false);
    expect(isDisposableTrialEmail("sam@mailinatorclinic.ca")).toBe(false);
    expect(isDisposableTrialEmail("sam@mailinator.com.example")).toBe(false);
    expect(isDisposableTrialEmail("no-at-sign")).toBe(false);
    expect(isDisposableTrialEmail("")).toBe(false);
  });

  it("refuses domains from the maintained list and the ones it lacks", () => {
    // From the disposable-email-domains list, missing from the old hand-kept one.
    expect(isDisposableTrialEmail("sam@10minutemail.net")).toBe(true);
    expect(isDisposableTrialEmail("sam@tempomailusa.com")).toBe(true);
    expect(isDisposableTrialEmail("sam@33mail.com")).toBe(true);
    expect(isDisposableTrialEmail("sam@gmail.com")).toBe(false);
    expect(isDisposableTrialEmail("sam@outlook.com")).toBe(false);
  });
});

describe("a trial's disposable website check", () => {
  it("refuses a website on a disposable inbox service, with or without a scheme or www", () => {
    expect(isDisposableTrialWebsite("https://tempomailusa.com/")).toBe(true);
    expect(isDisposableTrialWebsite("tempomailusa.com")).toBe(true);
    expect(isDisposableTrialWebsite("https://www.TempoMailUSA.com/inbox?x=1")).toBe(true);
    expect(isDisposableTrialWebsite("http://mailinator.com")).toBe(true);
  });

  it("accepts a business's own site, nothing, and a value that isn't a URL", () => {
    expect(isDisposableTrialWebsite("https://acmedental.ca/")).toBe(false);
    expect(isDisposableTrialWebsite("https://yopmaildental.ca")).toBe(false);
    expect(isDisposableTrialWebsite(null)).toBe(false);
    expect(isDisposableTrialWebsite("")).toBe(false);
    expect(isDisposableTrialWebsite("https://")).toBe(false);
  });

  it("refuses the trial when either the email or the website is disposable", () => {
    expect(isDisposableTrialIdentity({ email: "sam@acmedental.ca", websiteUrl: "https://acmedental.ca" })).toBe(false);
    expect(isDisposableTrialIdentity({ email: "sam@acmedental.ca", websiteUrl: null })).toBe(false);
    expect(isDisposableTrialIdentity({ email: "sam@yopmail.com", websiteUrl: "https://acmedental.ca" })).toBe(true);
    expect(isDisposableTrialIdentity({ email: "sam@gmail.com", websiteUrl: "https://tempomailusa.com/" })).toBe(true);
  });
});

describe("whether a trial needs a text", () => {
  // The network, the time zone and the device cookie are the caller's to set, so none of them stands in for a verified mobile.
  it("needs a text for every trial", () => {
    expect(trialNeedsPhoneVerification()).toBe(true);
  });

  it("reads Cloudflare's sentinel countries as unknown", () => {
    expect(isTrustedTrialIpCountry("CA")).toBe(true);
    expect(isTrustedTrialIpCountry(" xx ")).toBe(false);
    expect(isTrustedTrialIpCountry("t1")).toBe(false);
    expect(isTrustedTrialIpCountry(undefined)).toBe(false);
  });
});

describe("a trial number's country", () => {
  it("reads the trusted country, uppercased, and nothing for the sentinels or a missing one", () => {
    expect(trustedTrialIpCountry(" ca ")).toBe("CA");
    for (const value of [undefined, null, "", "X", "XXX", "XX", "T1"]) expect(trustedTrialIpCountry(value), String(value)).toBeNull();
  });

  it("matches only the country the person is in", () => {
    expect(trialCountryMatches("CA", "CA")).toBe(true);
    expect(trialCountryMatches("ca", "CA")).toBe(true);
    expect(trialCountryMatches("US", "CA")).toBe(false);
    expect(trialCountryMatches("BD", "US")).toBe(false);
  });

  it.each(["VI", "GU", "AS", "mp"])("gives the US Virgin Islands, Guam, American Samoa and the Northern Mariana Islands (%s) a US number", (country) => {
    expect(trialNumberCountryForIp(country)).toBe("US");
    expect(trialCountryMatches(country, "US")).toBe(true);
    expect(trialCountryMatches(country, "CA")).toBe(false);
  });

  it.each(["JE", "GG", "im"])("gives Jersey, Guernsey and the Isle of Man (%s) a GB number", (country) => {
    expect(trialNumberCountryForIp(country)).toBe("GB");
    expect(trialCountryMatches(country, "GB")).toBe(true);
  });

  it("keeps Puerto Rico's own trial numbers", () => {
    expect(trialNumberCountryForIp("PR")).toBe("PR");
    expect(trialCountryMatches("PR", "PR")).toBe(true);
    expect(trialCountryMatches("PR", "US")).toBe(false);
  });

  it("passes when the deployment trusts no country or the edge couldn't place the person", () => {
    for (const value of [undefined, null, "", "XX", "T1"]) expect(trialCountryMatches(value, "US"), String(value)).toBe(true);
  });
});

describe("sanctioned countries", () => {
  it("restricts Cuba, Iran, North Korea and Syria, whatever the case", () => {
    for (const country of ["CU", "IR", "KP", "SY", " ir "]) expect(isRestrictedNumberIpCountry(country), country).toBe(true);
  });

  it("leaves every other country, and no country, alone", () => {
    for (const country of ["CA", "US", "BD", "PK", "EG", "XX", "T1", "", null, undefined]) expect(isRestrictedNumberIpCountry(country), String(country)).toBe(false);
  });
});

describe("the request country's refusal of a host trial", () => {
  const trialCountries = ["US", "CA", "PR"];
  const refusal = (ipCountry: string | null | undefined, verifiedCountry: string | null = null) => hostTrialCountryRefusal({ ipCountry, verifiedCountry, trialCountries });

  it("refuses any number in a sanctioned country, with or without a mobile", () => {
    expect(refusal("IR")).toBe("number_country_restricted");
    expect(refusal("SY", "US")).toBe("number_country_restricted");
  });

  it("refuses a trial in a country without trial numbers", () => {
    for (const country of ["BD", "PK", "EG", "AU", "FR"]) expect(refusal(country), country).toBe("trial_country_mismatch");
  });

  it("offers a trial in a trial country or a US territory", () => {
    for (const country of ["US", "CA", "PR", "VI", "GU"]) expect(refusal(country), country).toBeNull();
  });

  it("refuses a verified mobile from another trial country, and leaves a mobile outside them to the paid-plan rule", () => {
    expect(refusal("US", "CA")).toBe("trial_country_mismatch");
    expect(refusal("CA", "CA")).toBeNull();
    expect(refusal("GU", "US")).toBeNull();
    expect(refusal("CA", "FR")).toBeNull();
  });

  it("refuses nothing without a trusted country", () => {
    for (const country of [undefined, null, "", "XX", "T1"]) {
      expect(refusal(country), String(country)).toBeNull();
      expect(refusal(country, "CA"), String(country)).toBeNull();
    }
  });
});

describe("the browser's country", () => {
  it("is the time zone's country, or the US for a US territory", () => {
    expect(browserNumberCountry("Asia/Dhaka")).toBe("BD");
    expect(browserNumberCountry("Asia/Dacca")).toBe("BD");
    expect(browserNumberCountry("America/Toronto")).toBe("CA");
    expect(browserNumberCountry("America/Puerto_Rico")).toBe("PR");
    expect(browserNumberCountry("Pacific/Guam")).toBe("US");
    expect(browserNumberCountry("Europe/London")).toBe("GB");
    expect(browserNumberCountry("Europe/Jersey")).toBe("GB");
    expect(browserNumberCountry("Europe/Isle_of_Man")).toBe("GB");
    expect(browserNumberCountry("America/Atka")).toBe("US");
    expect(browserNumberCountry("Australia/Currie")).toBe("AU");
  });

  it("is unknown without a zone that names a country", () => {
    for (const zone of [undefined, null, "", "Etc/UTC", "UTC", "Mars/Olympus"]) expect(browserNumberCountry(zone), String(zone)).toBeNull();
  });
});
