// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PageIntrosProvider } from "@/components/page-intros/page-intros-provider";
import { createRecordedBrowserTelemetry } from "@/lib/telemetry-testing";

const fixture = vi.hoisted(() => ({
  partner: { partnerId: "partner", name: "Bright Desk", role: "owner" as "owner" | "admin" | "member" },
  telemetry: null as ReturnType<typeof createRecordedBrowserTelemetry> | null,
  search: new URLSearchParams(),
  replace: vi.fn(),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en" }, t: (key: string) => key }) }));
vi.mock("next/navigation", () => ({ usePathname: () => "/partner/partner/payments", useRouter: () => ({ replace: fixture.replace }), useSearchParams: () => fixture.search }));
vi.mock("@/components/partner-shell", () => ({ useConsolePartner: () => fixture.partner }));
vi.mock("@/components/product-analytics", () => ({ useTelemetry: () => fixture.telemetry!.telemetry }));
vi.mock("@/components/branding-provider", () => ({ useBranding: () => ({ partner: null }) }));

import { PartnerStripeSurface } from "./partner-stripe-surface";

const none = { configured: true, status: "not_connected", accountId: null, country: null, currency: null, detailsSubmitted: false, chargesEnabled: false, payoutsEnabled: false, disconnectedAt: null };
const onboarding = { ...none, status: "onboarding", accountId: "acct_bright", country: "CA" };
const active = { ...onboarding, status: "active", currency: "CAD", detailsSubmitted: true, chargesEnabled: true, payoutsEnabled: true };
const assign = vi.fn();

beforeEach(() => {
  fixture.telemetry = createRecordedBrowserTelemetry();
  fixture.search = new URLSearchParams();
  fixture.partner = { ...fixture.partner, role: "owner" };
  vi.stubGlobal("location", { ...window.location, assign });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

function renderWith(respond: (url: string, init?: RequestInit) => Response | Promise<Response>, options?: { seenIntros?: readonly ("dashboard" | "partner_payments")[] }) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => respond(url, init));
  vi.stubGlobal("fetch", fetchMock);
  const surface = <PartnerStripeSurface />;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      {options?.seenIntros ? (
        <PageIntrosProvider onePerVisit={false} partnerId="partner" seen={options.seenIntros}>{surface}</PageIntrosProvider>
      ) : surface}
    </QueryClientProvider>,
  );
  return fetchMock;
}

const posts = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");

describe("the partner console's Stripe page", () => {
  it("connects a new account in the country the owner picks, records web.partner.stripe_onboarding_started and opens Stripe", async () => {
    const fetchMock = renderWith((url) => url.startsWith("/api/partner/stripe/onboarding") ? Response.json({ url: "https://connect.stripe.com/setup/s/abc" }) : Response.json(none));
    expect(await screen.findByRole("heading", { name: "stripe.connect.title" })).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText("stripe.connect.countryLabel"), "CA");
    await userEvent.click(screen.getByRole("button", { name: "stripe.connect.action" }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://connect.stripe.com/setup/s/abc"));
    const [url, init] = posts(fetchMock)[0]!;
    expect(url).toBe("/api/partner/stripe/onboarding");
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ partnerId: "partner", country: "CA" });
    fixture.telemetry!.expectEvent("web.partner.stripe_onboarding_started", { partnerId: "partner", resumed: false, pathname: "/partner/partner/payments" });
  });

  it("continues onboarding an account that has one, without asking for a country", async () => {
    const fetchMock = renderWith((url) => url.startsWith("/api/partner/stripe/onboarding") ? Response.json({ url: "https://connect.stripe.com/setup/s/again" }) : Response.json(onboarding));
    await userEvent.click(await screen.findByRole("button", { name: "stripe.onboarding.action" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://connect.stripe.com/setup/s/again"));
    expect(screen.queryByLabelText("stripe.connect.countryLabel")).toBeNull();
    expect(JSON.parse(String((posts(fetchMock)[0]![1] as RequestInit).body))).toEqual({ partnerId: "partner" });
    fixture.telemetry!.expectEvent("web.partner.stripe_onboarding_started", { partnerId: "partner", resumed: true, pathname: "/partner/partner/payments" });
  });

  it("asks Stripe for the account when the owner comes back, then drops the query from the address", async () => {
    fixture.search = new URLSearchParams("onboarding=return");
    const fetchMock = renderWith(() => Response.json(active));
    expect(await screen.findByText("stripe.active.title")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith("/api/partner/stripe?partnerId=partner&refresh=1", expect.anything());
    await waitFor(() => expect(fixture.replace).toHaveBeenCalledWith("/partner/partner/payments"));
    expect(screen.queryByText("acct_bright")).toBeNull();
    expect(screen.getByText("CAD")).toBeTruthy();
    expect(screen.getByRole("link", { name: "stripe.active.dashboard" }).getAttribute("href")).toBe("https://dashboard.stripe.com/");
  });

  it("opens a new link by itself when Stripe sends back an owner whose link expired", async () => {
    fixture.search = new URLSearchParams("onboarding=refresh");
    const fetchMock = renderWith((url) => url.startsWith("/api/partner/stripe/onboarding") ? Response.json({ url: "https://connect.stripe.com/setup/s/fresh" }) : Response.json(onboarding));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://connect.stripe.com/setup/s/fresh"));
    expect(posts(fetchMock)).toHaveLength(1);
  });

  it("says why Stripe didn't open, and records nothing", async () => {
    renderWith((url) => url.startsWith("/api/partner/stripe/onboarding") ? Response.json({ error: "Choose the country your business is in.", code: "invalid_country" }, { status: 400 }) : Response.json(none));
    await screen.findByRole("heading", { name: "stripe.connect.title" });
    await userEvent.selectOptions(screen.getByLabelText("stripe.connect.countryLabel"), "FR");
    await userEvent.click(screen.getByRole("button", { name: "stripe.connect.action" }));
    expect((await screen.findByRole("alert")).textContent).toBe("stripe.errors.invalidCountry");
    expect(assign).not.toHaveBeenCalled();
    expect(fixture.telemetry!.events).toEqual([]);
  });

  it("says the host hasn't finished setting up payments when Stripe refuses to create an account", async () => {
    renderWith((url) => url.startsWith("/api/partner/stripe/onboarding") ? Response.json({ error: "Payments aren't ready on this dashboard yet.", code: "stripe_platform_not_ready" }, { status: 409 }) : Response.json(none));
    await screen.findByRole("heading", { name: "stripe.connect.title" });
    await userEvent.selectOptions(screen.getByLabelText("stripe.connect.countryLabel"), "CA");
    await userEvent.click(screen.getByRole("button", { name: "stripe.connect.action" }));
    expect((await screen.findByRole("alert")).textContent).toBe("stripe.errors.platformNotReady");
    expect(assign).not.toHaveBeenCalled();
  });

  it("tells the owner when the deployment has no Stripe Connect, and offers nothing to click", async () => {
    renderWith(() => Response.json({ ...none, configured: false }));
    expect(await screen.findByText("stripe.notConfigured.title")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows a disconnected account's date and asks for a country to connect a new one", async () => {
    renderWith(() => Response.json({ ...active, status: "disconnected", disconnectedAt: "2026-10-20T12:00:00.000Z" }));
    expect(await screen.findByText("stripe.disconnected.title")).toBeTruthy();
    expect(screen.getByLabelText("stripe.connect.countryLabel")).toBeTruthy();
    expect(screen.getByRole("button", { name: "stripe.disconnected.action" })).toBeTruthy();
  });

  it("shows admins and members that only owners manage Stripe, without asking the server", async () => {
    fixture.partner = { ...fixture.partner, role: "admin" };
    const fetchMock = renderWith(() => Response.json(none));
    expect(await screen.findByText("stripe.ownersOnly")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows a busy skeleton while loading, then clears it and keeps no description sentence on the not_connected page body", async () => {
    let resolveFetch!: (response: Response) => void;
    renderWith(() => new Promise<Response>((resolve) => { resolveFetch = resolve; }));
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    resolveFetch(Response.json(none));
    const heading = await screen.findByRole("heading", { name: "stripe.connect.title" });
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    // No description paragraph is added under the not_connected card title.
    expect(heading.parentElement?.querySelector("p")).toBeNull();
  });

  it("shows an info tooltip beside the Client payments title", async () => {
    renderWith(() => Response.json(none));
    const info = await screen.findByRole("button", { name: "stripe.about" });
    await userEvent.hover(info);
    expect(await screen.findByText("stripe.tooltip")).toBeTruthy();
  });

  it("opens the partner_payments intro card on first visit when not connected, starts Stripe onboarding from the primary button, and dismisses on Later", async () => {
    const fetchMock = renderWith(
      (url) => url.startsWith("/api/partner/stripe/onboarding")
        ? Response.json({ url: "https://connect.stripe.com/setup/s/intro" })
        : url === "/api/page-intros"
          ? Response.json({ ok: true })
          : Response.json(none),
      { seenIntros: ["dashboard"] },
    );
    const dialog = await screen.findByRole("dialog", { name: "pages.partner_payments.title" });
    await userEvent.selectOptions(within(dialog).getByLabelText("stripe.connect.countryLabel"), "CA");
    await userEvent.click(within(dialog).getByRole("button", { name: "stripe.connect.action" }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://connect.stripe.com/setup/s/intro"));
    const onboardingPost = posts(fetchMock).find(([url]) => url === "/api/partner/stripe/onboarding");
    expect(JSON.parse(String((onboardingPost![1] as RequestInit).body))).toEqual({ partnerId: "partner", country: "CA" });
    const introPost = posts(fetchMock).find(([url]) => url === "/api/page-intros");
    expect(JSON.parse(String((introPost![1] as RequestInit).body))).toEqual({ intro: "partner_payments" });
    fixture.telemetry!.expectEvent("web.page.intro_dismissed", { partnerId: "partner", pageId: "partner_payments", method: "get_started" });
    fixture.telemetry!.expectEvent("web.partner.stripe_onboarding_started", { partnerId: "partner", resumed: false, pathname: "/partner/partner/payments" });
    cleanup();

    // Clicking Later dismisses the card without starting Stripe onboarding.
    assign.mockClear();
    fixture.telemetry = createRecordedBrowserTelemetry();
    const laterFetch = renderWith(
      (url) => url === "/api/page-intros" ? Response.json({ ok: true }) : Response.json(none),
      { seenIntros: ["dashboard"] },
    );
    const secondDialog = await screen.findByRole("dialog", { name: "pages.partner_payments.title" });
    await userEvent.click(within(secondDialog).getByRole("button", { name: "intros:actions.later" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posts(laterFetch).some(([url]) => url === "/api/partner/stripe/onboarding")).toBe(false);
    expect(posts(laterFetch).find(([url]) => url === "/api/page-intros")).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
    fixture.telemetry!.expectEvent("web.page.intro_dismissed", { partnerId: "partner", pageId: "partner_payments", method: "later" });
  });

  it("does not open the partner_payments intro card when Stripe is already connected", async () => {
    renderWith(() => Response.json(active), { seenIntros: ["dashboard"] });
    expect(await screen.findByText("stripe.active.title")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
