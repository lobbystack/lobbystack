// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ capabilities: ["activity", "setup", "team"] as string[] }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en" }, t: (key: string) => key }) }));
vi.mock("@/hooks/use-active-business", () => ({ useActiveBusiness: () => ({ businesses: { isLoading: false }, business: { businessId: "harbor", role: "business_owner" } }) }));
vi.mock("./business-capabilities-provider", () => ({ useBusinessCan: () => (capability: string) => fixture.capabilities.includes(capability) }));
vi.mock("./upgrade-plan-dialog-context", () => ({ useOpenUpgradePlanDialog: () => vi.fn() }));
vi.mock("@/lib/number-step", () => ({ useOpenNumberStep: () => vi.fn() }));
vi.mock("./phone-number-chooser", () => ({
  NumberCountrySelect: ({ countries, registrationCountries, value }: { countries: readonly string[]; registrationCountries?: readonly string[]; value: string | null }) => <p data-countries={[...countries, ...(registrationCountries ?? [])].join(",")} data-value={value ?? ""}>country select</p>,
  PhoneNumberChooser: ({ countries, registrationCountries }: { countries: readonly string[]; registrationCountries?: readonly string[] }) => <p data-countries={countries.join(",")} data-registration-countries={(registrationCountries ?? []).join(",")}>number chooser</p>,
  phoneNumberChooserApi: () => ({}),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { LivePhoneNumberSettingsSurface, phoneNumberChooserText } from "./live-phone-number-settings-surface";

beforeEach(() => { Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => null }); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** Serves the business's numbers, then `afterVerifying` once the phone step approved a code, and records every path the page asks for. */
function renderWith(
  numbers: Record<string, unknown>,
  afterVerifying?: Record<string, unknown>,
  agentId?: string,
  extra?: { outlook?: Record<string, unknown>; registrations?: unknown[]; requirements?: Record<string, unknown> },
) {
  const paths: string[] = [];
  let verified = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.split("?")[0]!;
    paths.push(init?.method === "POST" ? `POST ${path}` : path);
    if (path === "/api/phone-numbers") return Response.json({ phoneNumbers: [], activeClaim: null, replacement: { usedAt: null, activeClaim: null }, ...(verified && afterVerifying ? afterVerifying : numbers) });
    if (path === "/api/onboarding/numbers") return Response.json(extra?.outlook ?? { countries: ["US", "CA", "AU"], trialCountries: ["US", "CA"], suggestedCountry: "CA", verifyPhone: true });
    if (path === "/api/phone-numbers/registrations") return Response.json({ registrations: extra?.registrations ?? [] });
    if (path === "/api/phone-numbers/registrations/requirements") return Response.json(extra?.requirements ?? { requirements: { countryCode: "FR", fields: [], documents: [], address: false, fileTypes: ["application/pdf"] }, monthlyPriceCents: null });
    if (path === "/api/onboarding/phone-verification") return Response.json({ attemptId: "attempt-1", phoneE164: "+14165550123" }, { status: 202 });
    if (path === "/api/onboarding/phone-verification/check") { verified = true; return Response.json({ approved: true, status: "approved" }); }
    return new Response(null, { status: 404 });
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><LivePhoneNumberSettingsSurface {...(agentId ? { agentId } : {})} /></QueryClientProvider>);
  return paths;
}

describe("one agent's number", () => {
  const number = (e164: string, agentId: string) => ({ id: e164, e164, agentId, voiceEnabled: true, smsEnabled: false, status: "active", reclaimScheduledAt: null });
  it("shows the number calls to that agent come in on", async () => {
    renderWith({ partnerNumbers: { available: true }, phoneNumbers: [number("+14165550100", "agent-1"), number("+14165550199", "agent-2")] }, undefined, "agent-2");
    expect(await screen.findByText(/416.*555.*0199/)).toBeTruthy();
    expect(screen.queryByText(/416.*555.*0100/)).toBeNull();
  });

  it("has no number for an agent none reaches", async () => {
    renderWith({ partnerNumbers: { available: true }, phoneNumbers: [number("+14165550100", "agent-1")] }, undefined, "agent-3");
    expect(await screen.findByText("phoneNumber.current.empty")).toBeTruthy();
  });
});

describe("a partner's business on the phone number settings", () => {
  it("gets a number when its partner's tier allows one, without the billing it doesn't have", async () => {
    const paths = renderWith({ partnerNumbers: { available: true } });
    expect(await screen.findByText("phoneNumber.current.empty")).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }).hasAttribute("disabled")).toBe(false));
    expect(paths).not.toContain("/api/billing");
  });

  it("offers its partner's 14-day trial number through the same chooser, without the host's plans", async () => {
    const paths = renderWith({ partnerNumbers: { available: true, trial: true } });
    expect(await screen.findByText("phoneNumber.freeTrial.description")).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }).hasAttribute("disabled")).toBe(false));
    expect(screen.queryByRole("button", { name: "phoneNumber.requiresPaidPlan.upgradeCta" })).toBeNull();
    expect(paths).not.toContain("/api/number-trial");
  });

  it("asks someone with no verified mobile in the business to verify one before they pick the partner's trial number", async () => {
    const paths = renderWith({ partnerNumbers: { available: true, trial: true, refusal: null, phoneVerified: false } }, { partnerNumbers: { available: true, trial: true, refusal: null, phoneVerified: true } });
    await waitFor(() => expect(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }).hasAttribute("disabled")).toBe(false));
    await userEvent.click(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }));
    expect(await screen.findByText("phoneNumber.trialPhone.title")).toBeTruthy();
    expect(screen.queryByText("number chooser")).toBeNull();
    await userEvent.type(await screen.findByLabelText("phoneNumber.trialPhone.fields.mobileNumber"), "4165550123");
    await userEvent.click(screen.getByRole("button", { name: "phoneNumber.trialPhone.sendCode" }));
    await userEvent.type(await screen.findByRole("textbox"), "123456");
    expect(await screen.findByText("number chooser")).toBeTruthy();
    expect(paths).toEqual(expect.arrayContaining(["POST /api/onboarding/phone-verification", "POST /api/onboarding/phone-verification/check"]));
  });

  it("hands the chooser only the countries the server offers this person", async () => {
    renderWith({ partnerNumbers: { available: true }, numberCountries: ["US", "CA", "PR"] });
    await waitFor(() => expect(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }).hasAttribute("disabled")).toBe(false));
    await userEvent.click(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }));
    expect((await screen.findByText("number chooser")).getAttribute("data-countries")).toBe("US,CA,PR");
  });

  it("goes straight to the chooser for someone whose mobile is verified in the business", async () => {
    const paths = renderWith({ partnerNumbers: { available: true, trial: true, refusal: null, phoneVerified: true } });
    await waitFor(() => expect(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }).hasAttribute("disabled")).toBe(false));
    await userEvent.click(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }));
    expect(await screen.findByText("number chooser")).toBeTruthy();
    expect(paths).not.toContain("/api/onboarding/numbers");
  });

  it("says its partner needs a paid tier when the tier allows no more, and offers no plan of its own", async () => {
    renderWith({ partnerNumbers: { available: false, trial: false, refusal: "partner_number_limit_reached" } });
    expect(await screen.findByText("phoneNumber.partnerTierRequired.description")).toBeTruthy();
    expect(screen.queryByText("phoneNumber.requiresPaidPlan.description")).toBeNull();
    expect(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "phoneNumber.requiresPaidPlan.upgradeCta" })).toBeNull();
  });

  it("says numbers aren't available yet where no paid tier would help, as on the cloud without tier billing", async () => {
    renderWith({ partnerNumbers: { available: false, trial: false, refusal: "partner_numbers_unavailable" } });
    expect(await screen.findByText("phoneNumber.partnerNumbersUnavailable.description")).toBeTruthy();
    expect(screen.queryByText("phoneNumber.partnerTierRequired.description")).toBeNull();
    expect(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }).hasAttribute("disabled")).toBe(true);
  });

  it("shows the registration form directly for a country-locked partner business owner on a paid tier, without direct-plan billing or wholesale prices", async () => {
    const paths = renderWith(
      { partnerNumbers: { available: true, trial: false, refusal: null }, registrationCountries: ["FR", "DE", "ES", "IT", "MX"], numberCountries: [] },
      undefined,
      undefined,
      { outlook: { suggestedCountry: "FR", countryLocked: true, registrationCountries: ["FR", "DE", "ES", "IT", "MX"] } },
    );
    expect(await screen.findByLabelText("phoneNumber.registration.businessName")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "phoneNumber.freeTrial.cta" })).toBeNull();
    expect(screen.queryByText("phoneNumber.registration.price")).toBeNull();
    expect(paths).not.toContain("/api/billing");
  });

  it("does not show the registration form when a partner is on Free tier", async () => {
    renderWith(
      { partnerNumbers: { available: false, trial: false, refusal: "partner_number_limit_reached" }, registrationCountries: ["FR", "DE"], numberCountries: [] },
      undefined,
      undefined,
      { outlook: { suggestedCountry: "FR", countryLocked: true, registrationCountries: ["FR", "DE"] } },
    );
    expect(await screen.findByText("phoneNumber.partnerTierRequired.description")).toBeTruthy();
    expect(screen.queryByLabelText("phoneNumber.registration.businessName")).toBeNull();
  });

  it("lets an unlocked partner member open the dialog directly on the business's registration country with all countries available", async () => {
    renderWith(
      { partnerNumbers: { available: true, trial: false, refusal: null }, registrationCountries: ["FR", "DE", "MX"], numberCountries: ["US", "CA"] },
      undefined,
      undefined,
      { outlook: { suggestedCountry: "FR", countryLocked: false, registrationCountries: ["FR", "DE", "MX"] } },
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }).hasAttribute("disabled")).toBe(false));
    await userEvent.click(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }));
    const select = await screen.findByText("country select");
    expect(select.getAttribute("data-value")).toBe("FR");
    expect(select.getAttribute("data-countries")).toBe("US,CA,FR,DE,MX");
    expect(await screen.findByLabelText("phoneNumber.registration.businessName")).toBeTruthy();
  });

  it("shows an existing registration in review on the page and disables Get number for an unlocked partner member", async () => {
    renderWith(
      { partnerNumbers: { available: true, trial: false, refusal: null }, registrationCountries: ["FR", "DE"], numberCountries: ["US", "CA"] },
      undefined,
      undefined,
      {
        outlook: { suggestedCountry: "FR", countryLocked: false, registrationCountries: ["FR", "DE"] },
        registrations: [{ id: "reg-1", countryCode: "FR", kind: "local", status: "in_review", rejectedFields: [], monthlyPriceCents: null }],
      },
    );
    expect(await screen.findByText("phoneNumber.registration.status.in_review")).toBeTruthy();
    expect(screen.getByRole("button", { name: "phoneNumber.actions.getNumber" }).hasAttribute("disabled")).toBe(true);
  });
});

describe("the settings number chooser's errors", () => {
  const text = phoneNumberChooserText(((key: string) => key) as never);
  const refused = (code: string) => text.getErrorMessage(Object.assign(new Error("Server text in English."), { code }), "phoneNumber.picker.searchFailed");

  it("shows the translated neutral refusals instead of the server's English", () => {
    expect(refused("number_country_unavailable")).toBe("phoneNumber.countryUnavailable");
    expect(refused("number_trial_unavailable")).toBe("phoneNumber.planRequired");
  });
});
