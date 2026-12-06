import { describe, expect, it } from "vitest";

import { isPartnerSetupStepId, partnerSetupStepIds } from "./partnerSetup";

const deployment = { stripeConnect: true, stripeConnected: false, tierBilling: true };

describe("partnerSetupStepIds", () => {
  it("gives an owner every step where the deployment has Stripe Connect and bills tiers", () => {
    expect(partnerSetupStepIds({ role: "owner", ...deployment })).toEqual(["brand", "demo", "payments", "package", "business", "tier"]);
  });

  it("leaves out payments and packages without Stripe Connect, and the tier where nobody sells one", () => {
    expect(partnerSetupStepIds({ role: "owner", stripeConnect: false, stripeConnected: false, tierBilling: false })).toEqual(["brand", "demo", "business"]);
  });

  it("gives an admin the package step only once an owner connected Stripe, and never payments or the tier", () => {
    expect(partnerSetupStepIds({ role: "admin", ...deployment })).toEqual(["brand", "demo", "business"]);
    expect(partnerSetupStepIds({ role: "admin", ...deployment, stripeConnected: true })).toEqual(["brand", "demo", "package", "business"]);
  });

  it("gives a member no steps", () => {
    expect(partnerSetupStepIds({ role: "member", ...deployment, stripeConnected: true })).toEqual([]);
  });
});

it("knows the guide's step ids and nothing else", () => {
  expect(isPartnerSetupStepId("payments")).toBe(true);
  expect(isPartnerSetupStepId("testCall")).toBe(false);
  expect(isPartnerSetupStepId(1)).toBe(false);
});
