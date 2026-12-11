import { describe, expect, it } from "vitest";

import { isReservedEmailDomain, refusesReservedEmail } from "./auth";

describe("isReservedEmailDomain", () => {
  it.each(["a@example.com", "a@EXAMPLE.org", "a@mail.example.net", "a@clinic.test", "a@x.example", "a@x.invalid", "a@localhost", "a@example.com."])("finds %s reserved", (email) => {
    expect(isReservedEmailDomain(email)).toBe(true);
  });

  it.each(["a@maple-clinic.ca", "a@notexample.com", "a@example.co", "a@testing.com", "a@test.com"])("leaves %s alone", (email) => {
    expect(isReservedEmailDomain(email)).toBe(false);
  });
});

describe("refusesReservedEmail", () => {
  it("refuses only in production on the cloud", () => {
    expect(refusesReservedEmail("a@example.com", { NODE_ENV: "production", DEPLOYMENT_MODE: "cloud" })).toBe(true);
    expect(refusesReservedEmail("a@example.com", { NODE_ENV: "production", DEPLOYMENT_MODE: "self_hosted_standard" })).toBe(false);
    expect(refusesReservedEmail("a@example.test", { NODE_ENV: "production" })).toBe(false);
    expect(refusesReservedEmail("a@example.test", { NODE_ENV: "development", DEPLOYMENT_MODE: "cloud" })).toBe(false);
    expect(refusesReservedEmail("a@maple-clinic.ca", { NODE_ENV: "production", DEPLOYMENT_MODE: "cloud" })).toBe(false);
  });
});
