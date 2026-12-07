// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planEntitlement } from "@lobbystack/shared";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en" }, t: (key: string) => key }) }));
vi.mock("./upgrade-plan-dialog-context", () => ({ useOpenUpgradePlanDialog: () => vi.fn() }));
vi.mock("@/lib/number-step", () => ({ useOpenNumberStep: () => vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { LivePhoneNumberSettingsSurface } from "./live-phone-number-settings-surface";

// The agent's Phone page for a business on Free, with the 14-day trial number or without one.

const trialNumber = { id: "trial-line", e164: "+14165550100", agentId: "front-desk", status: "active", voiceEnabled: true, smsEnabled: true, reclaimScheduledAt: "2027-01-05T00:00:00.000Z", reclaimReason: "trial" };
const claim = { id: "claim", status: "provisioning", purpose: "onboarding" };
const clients: QueryClient[] = [];

beforeEach(() => { vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() }); });
afterEach(() => { cleanup(); clients.forEach((client) => client.clear()); clients.length = 0; vi.unstubAllGlobals(); });

/** The page on Free. `numbers` answers each read of the numbers in turn, the last one from then on. With `registers`, the workspace's country registers with the carrier, as France does. */
function renderFree(input: { numbers: Array<Record<string, unknown>>; trial?: Record<string, unknown>; registers?: boolean }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  client.setQueryData(["businesses"], { businesses: [{ businessId: "business", active: true, role: "business_owner" }] });
  // What else reads the business's numbers, already loaded elsewhere in the dashboard.
  for (const key of ["setup", "activation", "number-trial", "agents"]) client.setQueryData([key, "business"], {});
  const reads = [...input.numbers];
  const paths: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = url.split("?")[0]!;
    paths.push(path);
    if (path === "/api/phone-numbers") return Response.json({ phoneNumbers: [], activeClaim: null, replacement: { usedAt: null, activeClaim: null }, registrationCountries: input.registers ? ["FR"] : [], extraNumbers: { available: false, priced: false, refusal: "dedicated_number_requires_paid_plan" }, ...(reads.length > 1 ? reads.shift() : reads[0]) });
    if (path === "/api/billing") return Response.json({ effectivePlan: "free_cloud", entitlement: planEntitlement("free_cloud"), account: { plan: "free_cloud" } });
    if (path === "/api/number-trial") return Response.json({ trial: input.trial ?? { status: "none" } });
    if (path === "/api/onboarding/numbers") return Response.json({ suggestedCountry: "FR", countryLocked: true, registrationCountries: ["FR"] });
    if (path === "/api/phone-numbers/registrations") return Response.json({ registrations: [] });
    return new Response(null, { status: 404 });
  }));
  render(<QueryClientProvider client={client}><LivePhoneNumberSettingsSurface agentId="front-desk" /></QueryClientProvider>);
  return { client, paths };
}

describe("the Phone page on Free", () => {
  it("shows the trial number as the business's number, with no way to get another one", async () => {
    const { paths } = renderFree({ numbers: [{ phoneNumbers: [trialNumber] }], trial: { status: "active", e164: trialNumber.e164 }, registers: true });
    expect(await screen.findByText("(416) 555-0100")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "phoneNumber.requiresPaidPlan.upgradeCta" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "phoneNumber.freeTrial.cta" })).toBeNull();
    expect(screen.queryByText("phoneNumber.requiresPaidPlan.description")).toBeNull();
    // A business that holds a number isn't asked where to register for one.
    expect(paths).not.toContain("/api/onboarding/numbers");
    expect(paths).not.toContain("/api/phone-numbers/registrations");
  });

  it("waits for a number the claim is still buying, then shows it and refreshes Home, the trial banner and the agents", async () => {
    const { client } = renderFree({ numbers: [{ activeClaim: claim }, { phoneNumbers: [trialNumber] }] });
    expect(await screen.findByText("phoneNumber.picker.claiming")).toBeTruthy();
    expect(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByText("phoneNumber.requiresPaidPlan.description")).toBeNull();
    expect(screen.queryByRole("button", { name: "phoneNumber.requiresPaidPlan.upgradeCta" })).toBeNull();
    expect(await screen.findByText("(416) 555-0100", undefined, { timeout: 2500 })).toBeTruthy();
    for (const key of ["setup", "activation", "number-trial", "agents"]) await waitFor(() => expect(client.getQueryState([key, "business"])?.isInvalidated, key).toBe(true));
  });

  it("offers the free trial number to a business without one that can still start the trial", async () => {
    renderFree({ numbers: [{}], trial: { status: "available", phoneVerified: true } });
    expect(await screen.findByText("phoneNumber.freeTrial.description")).toBeTruthy();
    expect(screen.getByRole("button", { name: "phoneNumber.freeTrial.cta" })).toBeTruthy();
    expect(screen.queryByText("phoneNumber.requiresPaidPlan.description")).toBeNull();
  });

  it("offers the plans to a business without a number whose trial is over", async () => {
    renderFree({ numbers: [{}], trial: { status: "over" } });
    expect(await screen.findByText("phoneNumber.requiresPaidPlan.description")).toBeTruthy();
    expect(screen.getByRole("button", { name: "phoneNumber.requiresPaidPlan.upgradeCta" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "phoneNumber.freeTrial.cta" })).toBeNull();
  });
});
