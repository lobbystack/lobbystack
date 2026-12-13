// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnboardingNumberSurface } from "./onboarding-number-surface";
import { OnboardingTitleProvider } from "./onboarding-title";
import { createRecordedBrowserTelemetry } from "@/lib/telemetry-testing";
const navigation = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const telemetryRef = vi.hoisted(() => ({ current: null as ReturnType<typeof createRecordedBrowserTelemetry> | null }));
vi.mock("@/components/product-analytics", () => ({ useTelemetry: () => telemetryRef.current!.telemetry }));
vi.mock("next/navigation", () => ({ useRouter: () => navigation }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en" }, t: (key: string) => key }) }));
vi.mock("./onboarding-plan-surface", () => ({ OnboardingPlanSurface: () => <div>plans</div> }));
const clients: QueryClient[] = [];
// The title the step asks the page for, when it asks for one.
const page = { title: null as string | null };
// What the workspace list answers once the step refreshes it.
let businessesResponse: (stage: string) => Response | Promise<Response> = (stage) => Response.json({ businesses: [{ businessId: "business-1", active: true, onboardingStage: stage }] });
// What the chooser's own search, by area code or city, answers.
let searchResponse: () => Response = () => Response.json({ numbers: [] });
afterEach(() => { cleanup(); clients.forEach(client => client.clear()); clients.length = 0; vi.unstubAllGlobals(); });
beforeEach(() => { page.title = null; telemetryRef.current = createRecordedBrowserTelemetry(); navigation.push.mockReset(); navigation.replace.mockReset(); searchResponse = () => Response.json({ numbers: [] }); businessesResponse = (stage) => Response.json({ businesses: [{ businessId: "business-1", active: true, onboardingStage: stage }] }); });
function setup(initialStage: string, primary = false, pending = false, suggestion?: () => Response, trialRefusal: string | null = null, suggestedCountry: string | null = "CA", numberRequired = true, countryLocked = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }); clients.push(client);
  let stage = initialStage;
  client.setQueryData(["businesses"], { businesses: [{ businessId: "business-1", active: true, onboardingStage: stage }] });
  client.setQueryData(["onboarding-primary-number", "business-1"], { activeClaim: pending ? { id: "claim-1", status: "provisioning" } : null, phoneNumbers: primary ? [{ id: "phone-1", e164: "+15815550102", reclaimScheduledAt: null }] : [] });
  client.setQueryData(["onboarding-number-countries", "business-1"], { countries: ["US", "CA"], trialCountries: ["US", "CA"], suggestedCountry, verifyPhone: false, trialRefusal, verifiedPhone: null, numberRequired, countryLocked });
  const fetchMock = vi.fn(async (input: string) => {
    if (input.includes("/api/phone-numbers?")) return Response.json({ activeClaim: null, phoneNumbers: [{ id: "phone-1", e164: "+14165550100", reclaimScheduledAt: null }] });
    if (input.includes("/phone-numbers/search?")) return searchResponse();
    if (input.includes("/suggestion?")) return suggestion ? suggestion() : Response.json({ numbers: [{ phoneE164: "+14165550100", countryCode: "CA", claimToken: "signed-offer", capabilities: { sms: true, voice: true } }] });
    if (input.includes("/claim?")) return Response.json({ claimId: "claim-1" });
    if (input.includes("/claim/claim-1?")) return Response.json({ claim: { status: "claimed", requestedE164: "+14165550100", phoneNumberId: "phone-1" } });
    if (input.includes("/skip?")) { if (stage === "phone_number") stage = "attribution"; return Response.json({ ok: true }); }
    if (input === "/api/businesses") return businessesResponse(stage);
    if (input.includes("/api/onboarding/numbers?")) return Response.json({ joined: true });
    throw new Error(`Unexpected request: ${input}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<QueryClientProvider client={client}><OnboardingTitleProvider value={(key) => { page.title = key; }}><OnboardingNumberSurface /></OnboardingTitleProvider></QueryClientProvider>);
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

  it("offers the plans when the trial is refused, without saying why, and reports the neutral code", async () => {
    setup("phone_number", false, false, undefined, "number_trial_unavailable", "CA", true, true);
    expect(await screen.findByText("number.planRequired")).toBeTruthy();
    expect(screen.getByText("plans")).toBeTruthy();
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "number_trial_unavailable" }));
  });

  it("titles the plans for choosing a plan, whether the outlook or the search refuses the trial", async () => {
    setup("phone_number", false, false, undefined, "number_trial_unavailable", "CA", true, true);
    expect(await screen.findByText("plans")).toBeTruthy();
    await waitFor(() => expect(page.title).toBe("plan.title"));
    cleanup();
    page.title = null;
    setup("phone_number", false, false, () => Response.json({ error: "To get a number, choose a plan.", code: "number_trial_unavailable" }, { status: 409 }), null, "CA", true, true);
    expect(await screen.findByText("plans")).toBeTruthy();
    await waitFor(() => expect(page.title).toBe("plan.title"));
  });

  it("lists only the account's own country, as text, even when the first search fails", async () => {
    setup("phone_number", false, false, () => Response.json({ error: "Try again." }, { status: 500 }), null, "CA", true, true);
    expect(await screen.findByText("number.loadFailed")).toBeTruthy();
    expect(screen.getByText("CA")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("keeps the way back to the dashboard after a refused search, and leaves on the first click", async () => {
    const fetchMock = setup("complete", false, false, () => Response.json({ error: "To get a number, choose a plan.", code: "number_trial_unavailable" }, { status: 409 }), null, "CA", true, true);
    expect(await screen.findByText("plans")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "number.skipLater" }));
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/"));
    expect(fetchMock.mock.calls.filter(([url]) => url.includes("/skip?"))).toHaveLength(1);
  });

  it("offers the plans with no country picker beside them", async () => {
    setup("phone_number", false, false, undefined, "number_trial_unavailable", "CA", true, true);
    expect(await screen.findByText("number.planRequired")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("says numbers aren't available, and lets the owner go on without one where the server allows it", async () => {
    const fetchMock = setup("phone_number", false, false, undefined, "number_country_unavailable", null, false, true);
    expect(await screen.findByText("number.countryUnavailable")).toBeTruthy();
    expect(screen.queryByText("plans")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "number.skipLater" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes("/skip?"))).toBe(true));
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "number_country_unavailable" }));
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
    expect(navigation.replace).toHaveBeenCalledWith("/");
  });
  it("shows the plans where a number needs one", async () => {
    setup("phone_number", false, false, () => Response.json({ error: "No trial here.", code: "dedicated_number_requires_paid_plan" }, { status: 402 }));
    expect(await screen.findByText("number.planRequired")).toBeTruthy();
    expect(screen.getByText("plans")).toBeTruthy();
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "dedicated_number_requires_paid_plan" }));
  });
  it("shows the paid plans before a search when the trial is already used, with no way on but a country without numbers", async () => {
    const fetchMock = setup("phone_number", false, false, undefined, "number_trial_unavailable");
    expect(await screen.findByText("number.planRequired")).toBeTruthy();
    expect(screen.getByText("plans")).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => url.includes("/suggestion?"))).toBe(false);
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "number_trial_unavailable" }));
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
    expect(navigation.replace).toHaveBeenCalledWith("/onboarding/attribution");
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
    setup("phone_number", false, false, undefined, "number_trial_unavailable", "US");
    const field = await screen.findByRole("combobox", { name: "number.country.label" });
    expect(field.textContent).toContain("US");
    cleanup();
    setup("phone_number", false, false, undefined, "number_trial_unavailable", null);
    const empty = await screen.findByRole("combobox", { name: "number.country.label" });
    // No country rather than the first one we sell numbers in.
    expect(empty.textContent).toContain("number.country.placeholder");
    expect(empty.textContent).not.toMatch(/US|CA/);
  });

  it("lists only the countries we sell numbers in beside the plans, then Other country", async () => {
    setup("phone_number", false, false, undefined, "number_trial_unavailable", null);
    await userEvent.click(await screen.findByRole("combobox", { name: "number.country.label" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["US", "CA", "number.country.other"]);
  });
  it("opens the way on without a number once the owner picks Other country, beside the paid plans", async () => {
    const fetchMock = setup("phone_number", false, false, undefined, "number_trial_unavailable");
    // A country we sell numbers in keeps the owner on the plans.
    await userEvent.click(await screen.findByRole("combobox", { name: "number.country.label" }));
    await userEvent.click(await screen.findByRole("option", { name: "US" }));
    expect(screen.getByText("plans")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "number.country.continue" })).toBeNull();
    await userEvent.click(screen.getByRole("combobox", { name: "number.country.label" }));
    await userEvent.click(await screen.findByRole("option", { name: "number.country.other" }));
    // The way on lists only countries we sell no numbers in.
    const country = await screen.findByRole("combobox", { name: "number.country.label" });
    await userEvent.click(country);
    expect(screen.queryByRole("option", { name: /Canada/ })).toBeNull();
    await userEvent.click(await screen.findByRole("option", { name: /France/ }));
    await userEvent.click(await screen.findByRole("button", { name: "number.country.notify" }));
    await screen.findByText("number.country.joined");
    const joined = fetchMock.mock.calls.find(([url]) => url.includes("/api/onboarding/numbers?"));
    expect(JSON.parse(String((joined as unknown as [string, RequestInit])[1].body))).toEqual({ countryCode: "FR" });
    telemetryRef.current!.expectEvent("web.onboarding.number_waitlist_joined", { businessId: "business-1", countryCode: "FR" });
    await userEvent.click(screen.getByRole("button", { name: "number.country.continue" }));
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/onboarding/attribution"));
    const skipped = fetchMock.mock.calls.find(([url]) => url.includes("/skip?"));
    expect(JSON.parse(String((skipped as unknown as [string, RequestInit])[1].body))).toEqual({ countryCode: "FR" });
    telemetryRef.current!.expectEvent("web.onboarding.number_skipped", { businessId: "business-1", countryCode: "FR" });
  });
  it("refreshes the workspace's stage after the waitlist and the skip, and keeps Continue busy until it leaves", async () => {
    let releaseBusinesses: () => void = () => {};
    const fetchMock = setup("phone_number", false, false, undefined, "number_trial_unavailable");
    await userEvent.click(await screen.findByRole("combobox", { name: "number.country.label" }));
    await userEvent.click(await screen.findByRole("option", { name: "number.country.other" }));
    await userEvent.click(await screen.findByRole("combobox", { name: "number.country.label" }));
    await userEvent.click(await screen.findByRole("option", { name: /France/ }));
    await userEvent.click(await screen.findByRole("button", { name: "number.country.notify" }));
    await screen.findByText("number.country.joined");
    // The refreshed workspace list answers only when the test says so.
    businessesResponse = (stage) => new Promise((resolve) => { releaseBusinesses = () => resolve(Response.json({ businesses: [{ businessId: "business-1", active: true, onboardingStage: stage }] })); });
    await userEvent.click(screen.getByRole("button", { name: "number.country.continue" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === "/api/businesses")).toBe(true));
    // Saved, but the cached stage is still the number step's: no navigation yet, and no second skip.
    const busy = screen.getByRole("button", { name: "common:pending.continuing" }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    expect(navigation.replace).not.toHaveBeenCalled();
    await act(async () => { releaseBusinesses(); });
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/onboarding/attribution"));
    expect(navigation.replace).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.filter(([url]) => url.includes("/skip?"))).toHaveLength(1);
  });
  it("lists only the countries we sell numbers in, then Other country", async () => {
    setup("phone_number");
    await userEvent.click(await screen.findByRole("combobox", { name: "number.countryLabel" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["US", "CA", "number.country.other"]);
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
  it("shows the plans when the search refuses a trial", async () => {
    setup("phone_number", false, false, () => Response.json({ error: "To get a number, choose a plan.", code: "number_trial_unavailable" }, { status: 409 }));
    expect(await screen.findByText("number.planRequired")).toBeTruthy();
    expect(screen.getByText("plans")).toBeTruthy();
  });
  it("offers no number and no plans where numbers aren't available", async () => {
    const fetchMock = setup("phone_number", false, false, undefined, "number_country_unavailable", "IR");
    expect(await screen.findByText("number.countryUnavailable")).toBeTruthy();
    expect(screen.queryByText("plans")).toBeNull();
    expect(screen.queryByRole("button", { name: "number.select" })).toBeNull();
    // The time zone's country has no numbers, but the way on without one stays closed.
    expect(screen.queryByRole("button", { name: "number.country.continue" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "number.country.label" })).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => url.includes("/suggestion?"))).toBe(false);
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "number_country_unavailable" }));
    expect(screen.queryByRole("button", { name: "number.skipLater" })).toBeNull();
  });
  it("offers no plans when the search says numbers aren't available", async () => {
    setup("phone_number", false, false, () => Response.json({ error: "Phone numbers aren't available.", code: "number_country_unavailable" }, { status: 403 }));
    expect(await screen.findByText("number.countryUnavailable")).toBeTruthy();
    expect(screen.queryByText("plans")).toBeNull();
    await waitFor(() => telemetryRef.current!.expectEvent("web.onboarding.number_unavailable", { businessId: "business-1", code: "number_country_unavailable" }));
  });
  it.each([
    ["number_trial_unavailable", 409, "number.planRequired", true],
    ["number_country_unavailable", 403, "number.countryUnavailable", false],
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
  it("shows one line for every trial refusal", async () => {
    for (const refusal of ["number_trial_unavailable", "dedicated_number_requires_paid_plan"]) {
      setup("phone_number", false, false, undefined, refusal);
      expect(await screen.findByText("number.planRequired")).toBeTruthy();
      cleanup();
    }
  });
});

describe("a free trial's mobile", () => {
  /** A direct owner on the number step whose trial needs a mobile, with `verified` once the code checks out. */
  function setupTrialPhone(suggestion: () => Response = () => Response.json({ market: { countryCode: "CA" }, countryFixed: true, numbers: [{ phoneE164: "+14165550100", countryCode: "CA", claimToken: "signed-offer", capabilities: { sms: true, voice: true } }] })) {
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => null });
    const state = { verified: false, title: null as string | null };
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
    render(<QueryClientProvider client={client}><OnboardingTitleProvider value={(key) => { state.title = key; }}><OnboardingNumberSurface /></OnboardingTitleProvider></QueryClientProvider>);
    return { fetchMock, state };
  }

  it("asks for the mobile first under the verification's title, with labels and buttons only, then searches", async () => {
    const { fetchMock, state } = setupTrialPhone();
    await screen.findByLabelText("phoneNumber.trialPhone.fields.mobileNumber");
    await waitFor(() => expect(state.title).toBe("verifyPhone.title"));
    expect(screen.queryByRole("heading")).toBeNull();
    expect(document.querySelector("[data-slot='field-description']")).toBeNull();
    expect(screen.queryByRole("button", { name: "number.select" })).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => url.includes("/suggestion?"))).toBe(false);
    await userEvent.type(screen.getByLabelText("phoneNumber.trialPhone.fields.mobileNumber"), "4165550123");
    await userEvent.click(screen.getByRole("button", { name: "phoneNumber.trialPhone.sendCode" }));
    await userEvent.type(await screen.findByRole("textbox", { name: "phoneNumber.trialPhone.code.label" }), "123456");
    expect(await screen.findByRole("button", { name: "number.select" })).toBeTruthy();
    // Past the mobile, the page's own title comes back.
    expect(state.title).toBeNull();
    telemetryRef.current!.expectEvent("web.onboarding.phone_verified", { businessId: "business-1", countryCode: "CA" });
  });

  it("refuses a mobile without saying why", async () => {
    setupTrialPhone();
    vi.mocked(fetch).mockImplementation(async (input) => String(input).includes("/phone-verification?") ? Response.json({ error: "This number can't be verified. Try another one.", code: "phone_not_accepted" }, { status: 422 }) : Response.json({}));
    await userEvent.type(await screen.findByLabelText("phoneNumber.trialPhone.fields.mobileNumber"), "4165550123");
    await userEvent.click(screen.getByRole("button", { name: "phoneNumber.trialPhone.sendCode" }));
    expect(await screen.findByText("phoneNumber.trialPhone.errors.notAccepted")).toBeTruthy();
  });

  it("goes back to the mobile when the search says the trial needs one", async () => {
    const { state } = setupTrialPhone(() => Response.json({ error: "Verify.", code: "phone_verification_required" }, { status: 409 }));
    // The cached outlook said the mobile was verified; the search and a fresh outlook disagree.
    act(() => { clients[0]!.setQueryData(["onboarding-number-countries", "business-1"], { countries: ["US", "CA"], trialCountries: ["US", "CA"], suggestedCountry: "CA", trialPhoneRequired: false, trialRefusal: null, numberRequired: true, countryLocked: true }); });
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/suggestion?"))).toBe(true));
    expect(await screen.findByLabelText("phoneNumber.trialPhone.fields.mobileNumber")).toBeTruthy();
    await waitFor(() => expect(state.title).toBe("verifyPhone.title"));
  });

  it("starts the mobile on the account's own country where the business registers with the carrier for its number", async () => {
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => null });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }); clients.push(client);
    client.setQueryData(["businesses"], { businesses: [{ businessId: "business-1", active: true, onboardingStage: "phone_number" }] });
    client.setQueryData(["onboarding-primary-number", "business-1"], { activeClaim: null, phoneNumbers: [] });
    client.setQueryData(["onboarding-number-countries", "business-1"], { countries: ["US", "CA"], trialCountries: ["US", "CA"], trialPhoneCountries: ["US", "CA", "FR"], suggestedCountry: "FR", verifyPhone: true, trialPhoneRequired: true, trialRefusal: null, verifiedPhone: null, numberRequired: true, countryLocked: true, registrationCountries: ["FR"] });
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      if (input.includes("/api/phone-numbers/registrations?")) return Response.json({ registrations: [] });
      throw new Error(`Unexpected request: ${input}`);
    }));
    render(<QueryClientProvider client={client}><OnboardingNumberSurface /></QueryClientProvider>);
    expect(await screen.findByLabelText("phoneNumber.trialPhone.fields.mobileNumber")).toBeTruthy();
    const country = screen.getByRole("combobox", { name: "phoneNumber.trialPhone.fields.country" });
    expect(country.textContent).toContain("+33");
    await userEvent.click(country);
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([expect.stringContaining("+33")]);
  });
});

describe("ordering a number by city", () => {
  /** A Serbian business on the number step, in a country whose carrier names the number when it takes the order. */
  function setupCities(options: { awaitingCarrier?: boolean; claim?: Record<string, unknown> } = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }); clients.push(client);
    client.setQueryData(["businesses"], { businesses: [{ businessId: "business-1", active: true, onboardingStage: "phone_number" }] });
    client.setQueryData(["onboarding-primary-number", "business-1"], { activeClaim: options.awaitingCarrier ? { id: "claim-1", status: "provisioning", awaitingCarrier: true } : null, phoneNumbers: [] });
    client.setQueryData(["onboarding-number-countries", "business-1"], { countries: ["RS"], cityCountries: ["RS"], trialCountries: [], suggestedCountry: "RS", verifyPhone: false, trialRefusal: null, verifiedPhone: null, numberRequired: true });
    const fetchMock = vi.fn(async (input: string, _init?: RequestInit) => {
      if (input.includes("/api/phone-numbers?")) return Response.json({ activeClaim: options.awaitingCarrier ? { id: "claim-1", status: "provisioning", awaitingCarrier: true } : null, phoneNumbers: [] });
      if (input.includes("/suggestion?")) return Response.json({ numbers: [], market: { countryCode: "RS" } });
      if (input.includes("/cities?")) return Response.json({ cities: ["Belgrade", "Novi Sad"] });
      if (input.includes("/order?")) return Response.json({ claimId: "claim-1" }, { status: 202 });
      if (input.includes("/claim/claim-1?")) return Response.json({ claim: { status: "provisioning", requestedE164: "+381211234567", phoneNumberId: null, providerOrderId: "381211234567", ...options.claim } });
      if (input.includes("/api/onboarding/stage?")) return Response.json({ ok: true, stage: "attribution" });
      throw new Error(`Unexpected request: ${input}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<QueryClientProvider client={client}><OnboardingNumberSurface /></QueryClientProvider>);
    return fetchMock;
  }

  it("offers Serbia's cities, and moves on to the next step once the carrier has the order but hasn't activated it", async () => {
    const fetchMock = setupCities();
    await userEvent.click((await screen.findAllByRole("button", { name: "number.select" }))[1]!);
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/onboarding/attribution"), { timeout: 4000 });
    const order = fetchMock.mock.calls.find(([url]) => String(url).includes("/order?"))!;
    expect(JSON.parse(String((order[1] as RequestInit).body)).selection).toEqual({ countryCode: "RS", kind: "local", city: "Novi Sad" });
    const stage = fetchMock.mock.calls.find(([url]) => String(url).includes("/api/onboarding/stage?"))!;
    expect(JSON.parse(String((stage[1] as RequestInit).body))).toEqual({ to: "attribution" });
  });

  it("moves a returning owner on when an order is still with the carrier, instead of waiting on the picker", async () => {
    const fetchMock = setupCities({ awaitingCarrier: true });
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/onboarding/attribution"), { timeout: 4000 });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/onboarding/stage?"))).toHaveLength(1);
  });
});
