import { describe, expect, it } from "vitest";

import { canVisitOnboardingStage, firstOnboardingStage, isOnboardingStage, isValidOnboardingTransition, normalizeOnboardingStage, onboardingSteps, resolveOnboardingRoute, selectPreferredMembership } from "./onboarding";

describe("onboarding stages", () => {
  it("maps persisted stages to their dedicated routes", () => {
    expect(resolveOnboardingRoute("language")).toBe("/onboarding/language");
    expect(resolveOnboardingRoute("verify_phone")).toBe("/onboarding/verify-phone");
    expect(resolveOnboardingRoute("phone_number_claiming")).toBe("/onboarding/number");
    expect(resolveOnboardingRoute("meet")).toBe("/onboarding/meet");
    expect(resolveOnboardingRoute("complete")).toBe("/");
  });

  it("resumes retired stages at the next step that still exists", () => {
    for (const stage of ["plan", "verify_phone_code", "knowledge", "greeting", "test_call"]) {
      expect(normalizeOnboardingStage(stage)).toBe("verify_phone");
      expect(resolveOnboardingRoute(stage)).toBe("/onboarding/verify-phone");
    }
    expect(normalizeOnboardingStage("not-a-stage")).toBe("create_business");
  });

  it("reads a direct business's phone step, and the legacy stages before it, as attribution", () => {
    const direct = { partnerId: null };
    for (const stage of ["verify_phone", "plan", "verify_phone_code", "knowledge", "greeting", "test_call"]) {
      expect(normalizeOnboardingStage(stage, direct)).toBe("attribution");
      expect(normalizeOnboardingStage(stage, { partnerId: "partner" })).toBe("verify_phone");
    }
    // The goal question left onboarding too, for everyone.
    expect(normalizeOnboardingStage("goal", direct)).toBe("attribution");
    expect(normalizeOnboardingStage("goal", { partnerId: "partner" })).toBe("attribution");
    expect(resolveOnboardingRoute("goal")).toBe("/onboarding/attribution");
  });

  it("reads the site, meets the agent, picks a plan, and claims a number last", () => {
    expect(isValidOnboardingTransition("create_business", "website")).toBe(true);
    expect(isValidOnboardingTransition("website", "attribution")).toBe(true);
    expect(isValidOnboardingTransition("website", "language")).toBe(true);
    expect(isValidOnboardingTransition("language", "attribution")).toBe(true);
    expect(isValidOnboardingTransition("website", "verify_phone")).toBe(false);
    expect(isValidOnboardingTransition("language", "verify_phone")).toBe(false);
    // A business old code left on verify_phone goes on to attribution or number.
    expect(isValidOnboardingTransition("verify_phone", "attribution")).toBe(true);
    expect(isValidOnboardingTransition("verify_phone", "phone_number")).toBe(true);
    // Meet your agent leads to the Go Live plans; paid plans unlock phone_number, Free finishes.
    expect(isValidOnboardingTransition("attribution", "meet")).toBe(true);
    expect(isValidOnboardingTransition("meet", "choose_plan")).toBe(true);
    expect(isValidOnboardingTransition("meet", "complete")).toBe(true);
    expect(isValidOnboardingTransition("choose_plan", "phone_number")).toBe(true);
    expect(isValidOnboardingTransition("choose_plan", "complete")).toBe(true);
    expect(isValidOnboardingTransition("phone_number", "complete")).toBe(true);
    expect(isValidOnboardingTransition("phone_number_claiming", "complete")).toBe(true);
    expect(isValidOnboardingTransition("phone_number_claiming", "choose_plan")).toBe(false);
    expect(isValidOnboardingTransition("choose_plan", "attribution")).toBe(false);
    expect(isValidOnboardingTransition("meet", "choose_plan", { partnerId: "partner", accessLevel: "full" })).toBe(false);
    expect(resolveOnboardingRoute("choose_plan")).toBe("/onboarding/plan");
    expect(isValidOnboardingTransition("attribution", "complete")).toBe(false);
    expect(isValidOnboardingTransition("complete", "website")).toBe(false);
  });

  it("skips the business, the number and attribution for a partner's business", () => {
    const partner = { partnerId: "partner", accessLevel: "full" } as const;
    const activity = { ...partner, accessLevel: "activity" } as const;
    expect(onboardingSteps(null)).toEqual(["create_business", "website", "language", "attribution", "meet", "choose_plan", "phone_number"]);
    expect(onboardingSteps({ partnerId: null, accessLevel: "activity" })).toEqual(onboardingSteps(null));
    expect(onboardingSteps(partner)).toEqual(["website", "language", "verify_phone", "meet"]);
    expect(onboardingSteps(activity)).toEqual(["verify_phone"]);
    expect(firstOnboardingStage({ partnerId: null, accessLevel: "full" })).toBe("website");
    expect(firstOnboardingStage(partner)).toBe("website");
    expect(firstOnboardingStage(activity)).toBe("verify_phone");
    expect(isValidOnboardingTransition("website", "verify_phone", partner)).toBe(true);
    expect(isValidOnboardingTransition("language", "verify_phone", partner)).toBe(true);
    expect(isValidOnboardingTransition("website", "phone_number", partner)).toBe(false);
    expect(isValidOnboardingTransition("verify_phone", "meet", partner)).toBe(true);
    expect(isValidOnboardingTransition("meet", "complete", partner)).toBe(true);
    expect(isValidOnboardingTransition("verify_phone", "complete", partner)).toBe(false);
    expect(isValidOnboardingTransition("verify_phone", "phone_number", partner)).toBe(false);
    expect(isValidOnboardingTransition("verify_phone", "attribution", partner)).toBe(false);
  });

  it("finishes an activity-level business at its owner's phone", () => {
    const activity = { partnerId: "partner", accessLevel: "activity" } as const;
    expect(isValidOnboardingTransition("verify_phone", "complete", activity)).toBe(true);
    expect(isValidOnboardingTransition("verify_phone", "meet", activity)).toBe(false);
    expect(isValidOnboardingTransition("verify_phone", "complete")).toBe(false);
  });

  it("rejects unknown persisted values", () => {
    expect(isOnboardingStage("not-a-stage")).toBe(false);
    expect(isOnboardingStage("toString")).toBe(false);
    expect(isOnboardingStage("constructor")).toBe(false);
    expect(isOnboardingStage("plan")).toBe(false);
    expect(isOnboardingStage("verify_phone")).toBe(true);
    expect(isOnboardingStage("attribution")).toBe(true);
  });

  it("allows completed and later stages to revisit every reached step", () => {
    expect(canVisitOnboardingStage("create_business", "website")).toBe(false);
    expect(canVisitOnboardingStage("website", "website")).toBe(true);
    expect(canVisitOnboardingStage("verify_phone", "language")).toBe(true);
    expect(canVisitOnboardingStage("verify_phone", "phone_number")).toBe(false);
    expect(canVisitOnboardingStage("phone_number_claiming", "phone_number")).toBe(true);
    expect(canVisitOnboardingStage("meet", "attribution")).toBe(true);
    expect(canVisitOnboardingStage("attribution", "meet")).toBe(false);
    expect(canVisitOnboardingStage("complete", "attribution")).toBe(true);
    expect(canVisitOnboardingStage("complete", "create_business")).toBe(true);
  });
});

describe("active business fallback", () => {
  it("prefers an operable membership over a viewer membership", () => {
    expect(selectPreferredMembership([{ business_id: "a", role: "viewer" }, { business_id: "b", role: "business_owner" }])?.business_id).toBe("b");
  });
  it("uses the first membership when every membership is a viewer", () => {
    expect(selectPreferredMembership([{ business_id: "a", role: "viewer" }, { business_id: "b", role: "viewer" }])?.business_id).toBe("a");
  });
  it("returns undefined when the user has no active membership", () => {
    expect(selectPreferredMembership([])).toBeUndefined();
  });
});
