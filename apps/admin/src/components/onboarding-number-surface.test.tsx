// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnboardingNumberSurface } from "./onboarding-number-surface";
import { createRecordedBrowserTelemetry } from "@/lib/telemetry-testing";
const navigation = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const telemetryRef = vi.hoisted(() => ({ current: null as ReturnType<typeof createRecordedBrowserTelemetry> | null }));
vi.mock("@/components/product-analytics", () => ({ useTelemetry: () => telemetryRef.current!.telemetry }));
vi.mock("next/navigation", () => ({ useRouter: () => navigation }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en" }, t: (key: string) => key }) }));
vi.mock("./onboarding-plan-surface", () => ({ OnboardingPlanSurface: () => <div>plans</div> }));
const clients: QueryClient[] = [];
// What the chooser's own search, by area code or city, answers.
let searchResponse: () => Response = () => Response.json({ numbers: [] });
afterEach(() => { cleanup(); clients.forEach(client => client.clear()); clients.length = 0; vi.unstubAllGlobals(); });
beforeEach(() => { telemetryRef.current = createRecordedBrowserTelemetry(); navigation.push.mockReset(); navigation.replace.mockReset(); searchResponse = () => Response.json({ numbers: [] }); });
function setup(stage: string, primary = false, pending = false, suggestion?: () => Response, trialRefusal: string | null = null, suggestedCountry: string | null = "CA", numberRequired = true, countryLocked = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }); clients.push(client);
  client.setQueryData(["businesses"], { businesses: [{ businessId: "business-1", active: true, onboardingStage: stage }] });
  client.setQueryData(["onboarding-primary-number", "business-1"], { activeClaim: pending ? { id: "claim-1", status: "provisioning" } : null, phoneNumbers: primary ? [{ id: "phone-1", e164: "+15815550102", reclaimScheduledAt: null }] : [] });
  client.setQueryData(["onboarding-number-countries", "business-1"], { countries: ["US", "CA"], trialCountries: ["US", "CA"], suggestedCountry, verifyPhone: false, trialRefusal, verifiedPhone: null, numberRequired, countryLocked });
  const fetchMock = vi.fn(async (input: string) => {
    if (input.includes("/api/phone-numbers?")) return Response.json({ activeClaim: null, phoneNumbers: [{ id: "phone-1", e164: "+14165550100", reclaimScheduledAt: null }] });
    if (input.includes("/phone-numbers/search?")) return searchResponse();
    if (input.includes("/suggestion?")) return suggestion ? suggestion() : Response.json({ numbers: [{ phoneE164: "+14165550100", countryCode: "CA", claimToken: "signed-offer", capabilities: { sms: true, voice: true } }] });
    if (input.includes("/claim?")) return Response.json({ claimId: "claim-1" });
    if (input.includes("/claim/claim-1?")) return Response.json({ claim: { status: "claimed", requestedE164: "+14165550100", phoneNumberId: "phone-1" } });
    if (input.includes("/skip?")) return Response.json({ ok: true });
    if (input.includes("/api/onboarding/numbers?")) return Response.json({ joined: true });
    throw new Error(`Unexpected request: ${input}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<QueryClientProvider client={client}><OnboardingNumberSurface /></QueryClientProvider>);
  return fetchMock;
}
describe("a number step locked to the browser's country", () => {
  const lockedSuggestion = () => Response.json({ market: { countryCode: "CA" }, countryFixed: true, numbers: [{ phoneE164: "+14165550100", countryCode: "CA", claimToken: "signed-offer", capabilities: { sms: true, voice: true } }] });

  it("shows the country as text, with no control to pick another", async () => {
    setup("phone_number", false, false, lockedSuggestion, null, "CA", true, true);
    expect(await screen.findByRole("button", { name: "number.select" })).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("CA")).toBeTruthy();
  });

  it("names a country without numbers as text, with the waitlist and the way on but no way back", async () => {
    const fetchMock = setup("phone_number", false, false, undefined, null, "BD", true, true);
    expect(await screen.findByRole("button", { name: "number.country.continue" })).toBeTruthy();
    expect(screen.getByText("Bangladesh")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByRole("button", { name: "number.country.notify" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "number.country.back" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "number.country.continue" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes("/skip?"))).toBe(true));
  });

  it("offers the plans when this device already started a trial, and reports why", async () => {
    setup("phone_number", false, false, undefined, "trial_device_limited", "CA", true, true);
    expect(await screen.findByText("number.refusals.device")).toBeTruthy();
    expect(screen.getByText("plans")).toBeTruthy();
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "trial_device_limited" }));
  });

  it("offers the plans with no country picker beside them", async () => {
    setup("phone_number", false, false, undefined, "trial_already_used", "CA", true, true);
    expect(await screen.findByText("number.refusals.trialUsed")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("says what to change when the time zone names no country, and lets the owner go on without a number", async () => {
    const fetchMock = setup("phone_number", false, false, undefined, "number_country_unknown", null, true, true);
    expect(await screen.findByText("number.refusals.countryUnknown")).toBeTruthy();
    expect(screen.queryByText("plans")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "number.skipLater" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes("/skip?"))).toBe(true));
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "number_country_unknown" }));
  });
});

describe("onboarding number API adapter", () => {
  it("resumes a provisioning claim after reload, then moves on with the new number", async () => {
    const fetchMock = setup("phone_number", false, true);
    expect(screen.queryByRole("button", { name: "number.select" })).toBeNull();
    expect(screen.queryByRole("button", { name: "number.skipLater" })).toBeNull();
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/onboarding/attribution"), { timeout: 2500 });
    expect(fetchMock.mock.calls.every(([url]) => url.includes("/api/phone-numbers?"))).toBe(true);
  });
  it("moves straight on to attribution once the business has a number", async () => {
    const fetchMock = setup("phone_number", true);
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/onboarding/attribution"));
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("returns to attribution when revisiting with a number", async () => {
    const fetchMock = setup("attribution", true);
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/onboarding/attribution"));
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(["attribution", "meet", "complete"])("claims a number from %s", async stage => {
    const fetchMock = setup(stage);
    await userEvent.click(await screen.findByRole("button", { name: "number.select" }));
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith({ attribution: "/onboarding/attribution", meet: "/onboarding/meet", complete: "/" }[stage]));
    const claimRequest = fetchMock.mock.calls.find(([url]) => url.includes("/claim?"));
    expect(claimRequest).toBeTruthy();
    const claimProperties = { businessId: "business-1", countryCode: "CA", selectionMode: "suggested", numberKind: "local" };
    telemetryRef.current!.expectEvent("web.onboarding.number_claim_started", claimProperties);
    telemetryRef.current!.expectEvent("web.onboarding.number_claim_completed", claimProperties);
  });
  it("offers a skip that returns a completed workspace to the dashboard", async () => {
    const fetchMock = setup("complete");
    await userEvent.click(await screen.findByRole("button", { name: "number.skipLater" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes("/skip?"))).toBe(true));
    expect(navigation.push).toHaveBeenCalledWith("/");
  });
  it("shows the plans where a number needs one", async () => {
    setup("phone_number", false, false, () => Response.json({ error: "No trial here.", code: "dedicated_number_requires_paid_plan" }, { status: 402 }));
    expect(await screen.findByText("number.refusals.paidPlan")).toBeTruthy();
    expect(screen.getByText("plans")).toBeTruthy();
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "dedicated_number_requires_paid_plan" }));
  });
  it("shows the paid plans before a search when the trial is already used, with no way on but a country without numbers", async () => {
    const fetchMock = setup("phone_number", false, false, undefined, "trial_already_used");
    expect(await screen.findByText("number.refusals.trialUsed")).toBeTruthy();
    expect(screen.getByText("plans")).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => url.includes("/suggestion?"))).toBe(false);
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "trial_already_used" }));
    expect(screen.queryByRole("button", { name: "number.skipLater" })).toBeNull();
    // The way on without a number waits for a country we sell none in.
    expect(screen.queryByRole("button", { name: "number.country.continue" })).toBeNull();
  });
  it("offers no skip to a cloud owner during onboarding", async () => {
    setup("phone_number");
    expect(await screen.findByRole("button", { name: "number.select" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "number.skipLater" })).toBeNull();
    expect(screen.queryByRole("button", { name: "number.country.continue" })).toBeNull();
  });
  it("keeps the skip at a self-hosted install, which has no trial to guard", async () => {
    const fetchMock = setup("phone_number", false, false, undefined, null, "CA", false);
    await userEvent.click(await screen.findByRole("button", { name: "number.skipLater" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes("/skip?"))).toBe(true));
    expect(navigation.push).toHaveBeenCalledWith("/onboarding/attribution");
  });
  it("opens the way on without a number at the start where the time zone points to a country without numbers, with that country chosen", async () => {
    setup("phone_number", false, false, undefined, null, "RS");
    expect(await screen.findByRole("button", { name: "number.country.continue" })).toBeTruthy();
    expect((screen.getByRole("combobox", { name: "number.country.label" }) as HTMLInputElement).value).toBe("Serbia");
    expect(screen.queryByRole("button", { name: "number.select" })).toBeNull();
    // Back to the numbers stays back: the time zone doesn't reopen the way on.
    await userEvent.click(screen.getByRole("button", { name: "number.country.back" }));
    expect(await screen.findByRole("button", { name: "number.select" })).toBeTruthy();
  });

  it("starts the plans' country on the time zone's country, or on none", async () => {
    setup("phone_number", false, false, undefined, "trial_already_used", "US");
    const field = await screen.findByRole("combobox", { name: "number.country.label" }) as HTMLInputElement;
    expect(field.value).toBe("United States");
    cleanup();
    setup("phone_number", false, false, undefined, "trial_already_used", null);
    const empty = await screen.findByRole("combobox", { name: "number.country.label" }) as HTMLInputElement;
    // No country rather than the first one we sell numbers in.
    expect(empty.value).toBe("");
    expect(empty.placeholder).toBe("number.country.placeholder");
  });

  it("filters the countries as the owner types in the field itself", async () => {
    setup("phone_number", false, false, undefined, "trial_already_used", null);
    const field = await screen.findByRole("combobox", { name: "number.country.label" });
    await userEvent.type(field, "381");
    expect(await screen.findByRole("option", { name: /Serbia/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Canada/ })).toBeNull();
    await userEvent.click(screen.getByRole("option", { name: /Serbia/ }));
    expect(await screen.findByRole("button", { name: "number.country.continue" })).toBeTruthy();
  });
  it("opens the way on without a number once the owner picks a country we sell none in, beside the paid plans", async () => {
    const fetchMock = setup("phone_number", false, false, undefined, "trial_already_used");
    const country = await screen.findByRole("combobox", { name: "number.country.label" });
    // A country we sell numbers in keeps the owner on the plans.
    await userEvent.click(country);
    await userEvent.click(await screen.findByRole("option", { name: /Canada/ }));
    expect(screen.queryByRole("button", { name: "number.country.continue" })).toBeNull();
    await userEvent.click(country);
    await userEvent.click(await screen.findByRole("option", { name: /France/ }));
    await userEvent.click(await screen.findByRole("button", { name: "number.country.notify" }));
    await screen.findByText("number.country.joined");
    const joined = fetchMock.mock.calls.find(([url]) => url.includes("/api/onboarding/numbers?"));
    expect(JSON.parse(String((joined as unknown as [string, RequestInit])[1].body))).toEqual({ countryCode: "FR" });
    telemetryRef.current!.expectEvent("web.onboarding.number_waitlist_joined", { businessId: "business-1", countryCode: "FR" });
    await userEvent.click(screen.getByRole("button", { name: "number.country.continue" }));
    await waitFor(() => expect(navigation.push).toHaveBeenCalledWith("/onboarding/attribution"));
    const skipped = fetchMock.mock.calls.find(([url]) => url.includes("/skip?"));
    expect(JSON.parse(String((skipped as unknown as [string, RequestInit])[1].body))).toEqual({ countryCode: "FR" });
    telemetryRef.current!.expectEvent("web.onboarding.number_skipped", { businessId: "business-1", countryCode: "FR" });
  });
  it("lists only countries we sell no numbers in once the owner picks Other country, and goes back to the picker", async () => {
    setup("phone_number");
    await userEvent.click(await screen.findByRole("combobox", { name: "number.countryLabel" }));
    await userEvent.click(await screen.findByRole("option", { name: "number.country.other" }));
    const country = await screen.findByRole("combobox", { name: "number.country.label" });
    expect(screen.queryByRole("button", { name: "number.country.continue" })).toBeNull();
    await userEvent.click(country);
    await screen.findByRole("option", { name: /France/ });
    expect(screen.queryByRole("option", { name: /Canada/ })).toBeNull();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "number.country.back" }));
    expect(await screen.findByRole("button", { name: "number.select" })).toBeTruthy();
  });
  it("names an unverified email the search refuses", async () => {
    setup("phone_number", false, false, () => Response.json({ error: "Verify your email.", code: "email_verification_required" }, { status: 409 }));
    expect(await screen.findByText("number.refusals.emailVerification")).toBeTruthy();
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "email_verification_required" }));
  });
  it("shows the plans before a search when the trial number would be in another country than the owner's", async () => {
    const fetchMock = setup("phone_number", false, false, undefined, "trial_country_mismatch");
    expect(await screen.findByText("number.refusals.countryMismatch")).toBeTruthy();
    expect(screen.getByText("plans")).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => url.includes("/suggestion?"))).toBe(false);
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "trial_country_mismatch" }));
  });
  it("shows the plans when the search refuses the country", async () => {
    setup("phone_number", false, false, () => Response.json({ error: "Wrong country.", code: "trial_country_mismatch" }, { status: 409 }));
    expect(await screen.findByText("number.refusals.countryMismatch")).toBeTruthy();
    expect(screen.getByText("plans")).toBeTruthy();
  });
  it("offers no number and no plans in a country we can't sell numbers to", async () => {
    const fetchMock = setup("phone_number", false, false, undefined, "number_country_restricted", "IR");
    expect(await screen.findByText("number.refusals.countryRestricted")).toBeTruthy();
    expect(screen.queryByText("plans")).toBeNull();
    expect(screen.queryByRole("button", { name: "number.select" })).toBeNull();
    // The time zone's country has no numbers, but the way on without one stays closed.
    expect(screen.queryByRole("button", { name: "number.country.continue" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "number.country.label" })).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => url.includes("/suggestion?"))).toBe(false);
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "number_country_restricted" }));
  });
  it("offers no plans when the search refuses a sanctioned country", async () => {
    setup("phone_number", false, false, () => Response.json({ error: "Not here.", code: "number_country_restricted" }, { status: 403 }));
    expect(await screen.findByText("number.refusals.countryRestricted")).toBeTruthy();
    expect(screen.queryByText("plans")).toBeNull();
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "number_country_restricted" }));
  });
  it.each([
    ["trial_country_mismatch", 409, "number.refusals.countryMismatch", true],
    ["number_country_restricted", 403, "number.refusals.countryRestricted", false],
  ] as const)("routes %s from an area code search to its screen", async (code, status, text, plans) => {
    setup("phone_number");
    await screen.findByRole("button", { name: "number.select" });
    searchResponse = () => Response.json({ error: "Refused.", code }, { status });
    await userEvent.type(screen.getByLabelText("number.areaCodeLabel"), "212");
    await userEvent.click(screen.getByRole("button", { name: "number.search" }));
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByText("plans") !== null).toBe(plans);
    expect(screen.queryByRole("button", { name: "number.select" })).toBeNull();
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code }));
  });
  it("names the network limit, and the market without a trial", async () => {
    setup("phone_number", false, false, undefined, "trial_ip_limited");
    expect(await screen.findByText("number.refusals.network")).toBeTruthy();
    cleanup();
    setup("phone_number", false, false, undefined, "dedicated_number_requires_paid_plan");
    expect(await screen.findByText("number.refusals.paidPlan")).toBeTruthy();
  });
});

describe("a free trial's mobile", () => {
  /** A direct owner on the number step whose trial needs a mobile, with `verified` once the code checks out. */
  function setupTrialPhone(suggestion: () => Response = () => Response.json({ market: { countryCode: "CA" }, countryFixed: true, numbers: [{ phoneE164: "+14165550100", countryCode: "CA", claimToken: "signed-offer", capabilities: { sms: true, voice: true } }] })) {
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => null });
    const state = { verified: false };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }); clients.push(client);
    client.setQueryData(["businesses"], { businesses: [{ businessId: "business-1", active: true, onboardingStage: "phone_number" }] });
    client.setQueryData(["onboarding-primary-number", "business-1"], { activeClaim: null, phoneNumbers: [] });
    const outlook = () => ({ countries: ["US", "CA"], trialCountries: ["US", "CA"], suggestedCountry: "CA", verifyPhone: !state.verified, trialPhoneRequired: !state.verified, trialRefusal: null, verifiedPhone: state.verified ? "+14165550123" : null, numberRequired: true, countryLocked: true });
    client.setQueryData(["onboarding-number-countries", "business-1"], outlook());
    const fetchMock = vi.fn(async (input: string) => {
      if (input.includes("/api/onboarding/numbers?")) return Response.json(outlook());
      if (input.includes("/phone-verification/check?")) { state.verified = true; return Response.json({ approved: true, status: "approved" }); }
      if (input.includes("/phone-verification?")) return Response.json({ attemptId: "attempt-1", phoneE164: "+14165550123" }, { status: 202 });
      if (input.includes("/suggestion?")) return suggestion();
      throw new Error(`Unexpected request: ${input}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<QueryClientProvider client={client}><OnboardingNumberSurface /></QueryClientProvider>);
    return { fetchMock, state };
  }

  it("asks for the mobile first, with labels and buttons only, then searches", async () => {
    const { fetchMock } = setupTrialPhone();
    expect(await screen.findByRole("heading", { name: "phoneNumber.trialPhone.title" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "number.select" })).toBeNull();
    expect(screen.queryByText("phoneNumber.trialPhone.description")).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => url.includes("/suggestion?"))).toBe(false);
    await userEvent.type(screen.getByLabelText("phoneNumber.trialPhone.fields.mobileNumber"), "4165550123");
    await userEvent.click(screen.getByRole("button", { name: "phoneNumber.trialPhone.sendCode" }));
    await userEvent.type(await screen.findByRole("textbox", { name: "phoneNumber.trialPhone.code.label" }), "123456");
    expect(await screen.findByRole("button", { name: "number.select" })).toBeTruthy();
    telemetryRef.current!.expectEvent("web.onboarding.phone_verified", { businessId: "business-1", countryCode: "CA" });
  });

  it("names a mobile that already had a trial", async () => {
    setupTrialPhone();
    vi.mocked(fetch).mockImplementation(async (input) => String(input).includes("/phone-verification?") ? Response.json({ error: "Used.", code: "trial_already_used" }, { status: 409 }) : Response.json({}));
    await userEvent.type(await screen.findByLabelText("phoneNumber.trialPhone.fields.mobileNumber"), "4165550123");
    await userEvent.click(screen.getByRole("button", { name: "phoneNumber.trialPhone.sendCode" }));
    expect(await screen.findByText("phoneNumber.trialPhone.errors.trialUsed")).toBeTruthy();
  });

  it("goes back to the mobile when the search says the trial needs one", async () => {
    setupTrialPhone(() => Response.json({ error: "Verify.", code: "phone_verification_required" }, { status: 409 }));
    // The cached outlook said the mobile was verified; the search and a fresh outlook disagree.
    act(() => { clients[0]!.setQueryData(["onboarding-number-countries", "business-1"], { countries: ["US", "CA"], trialCountries: ["US", "CA"], suggestedCountry: "CA", trialPhoneRequired: false, trialRefusal: null, numberRequired: true, countryLocked: true }); });
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/suggestion?"))).toBe(true));
    expect(await screen.findByRole("heading", { name: "phoneNumber.trialPhone.title" })).toBeTruthy();
    expect(screen.queryByText("number.refusals.verification")).toBeNull();
  });
});
