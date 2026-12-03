import { describe, expect, it } from "vitest";

import { BROWSER_TIMEZONE_HEADER } from "./browser-timezone";
import { refusesSignupCountry } from "./signup-country";

const from = (timezone?: string) => new Headers(timezone ? { [BROWSER_TIMEZONE_HEADER]: timezone } : {});
const cloud = { DEPLOYMENT_MODE: "cloud" };

describe("refusesSignupCountry", () => {
  it("refuses an email sign-up and a Google sign-in from a blocked country on the cloud", () => {
    expect(refusesSignupCountry("/sign-up/email", from("Asia/Kolkata"), cloud)).toBe(true);
    expect(refusesSignupCountry("/sign-in/social", from("Asia/Dhaka"), cloud)).toBe(true);
    expect(refusesSignupCountry("/sign-up/email", from("Asia/Tehran"), cloud)).toBe(true);
  });

  it("lets anyone sign up on a self-hosted server, whatever their time zone", () => {
    for (const mode of ["self_hosted_standard", "development", undefined]) {
      expect(refusesSignupCountry("/sign-up/email", from("Asia/Kolkata"), { DEPLOYMENT_MODE: mode }), String(mode)).toBe(false);
      expect(refusesSignupCountry("/sign-in/social", from("Asia/Kolkata"), { DEPLOYMENT_MODE: mode }), String(mode)).toBe(false);
    }
  });

  it("lets other countries, a missing time zone and other auth paths through", () => {
    expect(refusesSignupCountry("/sign-up/email", from("America/Toronto"), cloud)).toBe(false);
    expect(refusesSignupCountry("/sign-up/email", from(), cloud)).toBe(false);
    expect(refusesSignupCountry("/sign-in/email", from("Asia/Kolkata"), cloud)).toBe(false);
  });
});
