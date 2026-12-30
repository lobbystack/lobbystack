// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRecordedBrowserTelemetry } from "@/lib/telemetry-testing";

const fixture = vi.hoisted(() => ({
  partner: { partnerId: "partner", name: "Bright Desk", role: "owner" as "owner" | "admin" | "member" },
  pathname: "/partner/partner/businesses",
  mobile: false,
  telemetry: null as ReturnType<typeof createRecordedBrowserTelemetry> | null,
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en" }, t: (key: string, values?: Record<string, unknown>) => (values && "completed" in values ? `${key}:${String(values.completed)}/${String(values.total)}` : key) }) }));
vi.mock("next/navigation", () => ({ usePathname: () => fixture.pathname }));
// The page a step opens doesn't load here; the click's own handler still runs.
vi.mock("next/link", () => ({ default: ({ children, href, onClick, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => <a {...props} href={href} onClick={(event) => { event.preventDefault(); onClick?.(event); }}>{children}</a> }));
vi.mock("@/components/partner-shell-context", () => ({ useConsolePartner: () => fixture.partner }));
vi.mock("@/components/product-analytics", () => ({ useTelemetry: () => fixture.telemetry!.telemetry }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => fixture.mobile }));
vi.mock("sonner", () => ({ toast: fixture.toast }));

import { PartnerSetupGuide, type PartnerSetupGuideData } from "./partner-setup-guide";

type Status = PartnerSetupGuideData["steps"][number]["status"];
const guideWith = (statuses: Partial<Record<PartnerSetupGuideData["steps"][number]["id"], Status>>, ownerJoined = false): PartnerSetupGuideData => ({
  steps: (["brand", "demo", "payments", "package", "business", "tier"] as const).map((id) => ({ id, status: statuses[id] ?? "needs setup" })),
  skippedSteps: [],
  ownerJoined,
});

beforeEach(() => {
  fixture.partner = { ...fixture.partner, partnerId: "partner", role: "owner" };
  fixture.pathname = "/partner/partner/businesses";
  fixture.mobile = false;
  fixture.telemetry = createRecordedBrowserTelemetry();
  window.localStorage.clear();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

function renderGuide(initial: PartnerSetupGuideData | null, respond: (url: string, init?: RequestInit) => Response = () => Response.json(initial)) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => respond(url, init));
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><PartnerSetupGuide initial={initial} /></QueryClientProvider>);
  return { fetchMock, view, rerender: (next = initial) => view.rerender(<QueryClientProvider client={client}><PartnerSetupGuide initial={next} /></QueryClientProvider>) };
}

const patches = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PATCH").map(([url, init]) => ({ url, body: JSON.parse((init as RequestInit).body as string) }));

describe("the partner console's setup guide", () => {
  it("opens on the first step still to do, with done steps checked off, and links each step to its page", async () => {
    renderGuide(guideWith({ brand: "complete" }));
    const guide = await screen.findByRole("region", { name: "setupGuide.title" });
    expect(within(guide).getByText("setupGuide.progress:1/6")).toBeTruthy();
    expect(within(guide).getByText("setupGuide.steps.brand.title").className).toContain("line-through");
    // Demo is the first step left, so it's the one open.
    expect(within(guide).getByText("setupGuide.steps.demo.description")).toBeTruthy();
    expect(within(guide).getByRole("link", { name: "setupGuide.steps.demo.action" }).getAttribute("href")).toBe("/partner/partner/demos");
    expect(within(guide).queryByText("setupGuide.steps.payments.description")).toBeNull();

    // Another step opens on a click, with its own link.
    await userEvent.click(within(guide).getByRole("button", { name: "setupGuide.steps.tier.title" }));
    expect(within(guide).getByRole("link", { name: "setupGuide.steps.tier.action" }).getAttribute("href")).toBe("/partner/partner/billing");
  });

  it("records web.partner.setup_step_opened when the person follows a step, and gets out of the way on a phone", async () => {
    fixture.mobile = true;
    renderGuide(guideWith({}));
    const guide = await screen.findByRole("region", { name: "setupGuide.title" });
    await userEvent.click(within(guide).getByRole("link", { name: "setupGuide.steps.brand.action" }));
    fixture.telemetry!.expectEvent("web.partner.setup_step_opened", { partnerId: "partner", stepId: "brand", pathname: "/partner/partner/businesses" });
    expect(screen.queryByRole("region", { name: "setupGuide.title" })).toBeNull();
    expect(screen.getByRole("button", { name: /setupGuide\.title/ })).toBeTruthy();
  });

  it("minimizes to a button that remembers its state in this browser, and opens again from it", async () => {
    const first = renderGuide(guideWith({}));
    await userEvent.click(await screen.findByRole("button", { name: "setupGuide.minimize" }));
    expect(screen.queryByRole("region")).toBeNull();
    const reopen = screen.getByRole("button", { name: /setupGuide\.title/ });
    expect(reopen.textContent).toContain("setupGuide.progress:0/6");
    first.view.unmount();

    renderGuide(guideWith({}));
    await userEvent.click(await screen.findByRole("button", { name: /setupGuide\.title/ }));
    expect(screen.getByRole("region", { name: "setupGuide.title" })).toBeTruthy();
    expect(window.localStorage.length).toBe(0);
  });

  it("skips payments and the package step together when the partner bills clients itself, and records web.partner.setup_step_skipped", async () => {
    const { fetchMock } = renderGuide(guideWith({ brand: "complete", demo: "skipped" }), (_url, init) => Response.json(init?.method === "PATCH" ? guideWith({ brand: "complete", demo: "skipped", payments: "skipped", package: "skipped" }) : guideWith({})));
    const guide = await screen.findByRole("region", { name: "setupGuide.title" });
    await userEvent.click(within(guide).getByRole("button", { name: "setupGuide.steps.payments.skip" }));
    await waitFor(() => expect(within(guide).getByText("setupGuide.steps.business.description")).toBeTruthy());
    expect(patches(fetchMock)).toEqual([{ url: "/api/partner/setup", body: { partnerId: "partner", stepIds: ["payments", "package"], skipped: true } }]);
    fixture.telemetry!.expectEvent("web.partner.setup_step_skipped", { partnerId: "partner", stepId: "payments", pathname: "/partner/partner/businesses" });
    // A step with nothing to do instead says Skip.
    expect(within(guide).getByRole("button", { name: "setupGuide.skip" })).toBeTruthy();
  });

  it("skips every open step on Skip setup, records web.partner.setup_guide_hidden, and goes away without a Setup complete toast", async () => {
    const skipped = guideWith({ brand: "complete", demo: "skipped", payments: "skipped", package: "skipped", business: "skipped", tier: "skipped" });
    const { fetchMock } = renderGuide(guideWith({ brand: "complete" }), (_url, init) => Response.json(init?.method === "PATCH" ? skipped : guideWith({ brand: "complete" })));
    await userEvent.click(await screen.findByRole("button", { name: "setupGuide.skipAll" }));
    await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
    expect(patches(fetchMock)[0]!.body).toEqual({ partnerId: "partner", stepIds: ["demo", "payments", "package", "business", "tier"], skipped: true });
    fixture.telemetry!.expectEvent("web.partner.setup_guide_hidden", { partnerId: "partner", remaining: 5, pathname: "/partner/partner/businesses" });
    expect(fixture.toast.success).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /setupGuide\.title/ })).toBeNull();
  });

  it("shows Setup complete when the partner finishes the final step", async () => {
    const almostDone = guideWith({ brand: "complete", demo: "complete", payments: "skipped", package: "skipped", business: "complete" });
    const allDone = guideWith({ brand: "complete", demo: "complete", payments: "skipped", package: "skipped", business: "complete", tier: "complete" });
    let current = almostDone;
    const { rerender } = renderGuide(almostDone, () => Response.json(current));
    await screen.findByRole("region", { name: "setupGuide.title" });
    current = allDone;
    fixture.pathname = "/partner/partner/team";
    rerender(almostDone);
    await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
    expect(fixture.toast.success).toHaveBeenCalledWith("setupGuide.finished");
  });

  it("stays quiet on a move to another partner whose guide is done", async () => {
    const done = guideWith({ brand: "complete", demo: "complete", payments: "skipped", package: "skipped", business: "complete", tier: "complete" });
    const { rerender } = renderGuide(guideWith({ brand: "complete" }));
    await screen.findByRole("region", { name: "setupGuide.title" });
    // The console's layout reads the other partner's guide with its page.
    fixture.partner = { ...fixture.partner, partnerId: "other" };
    rerender(done);
    await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fixture.toast.success).not.toHaveBeenCalled();
  });

  it("says when a skip fails and keeps the step", async () => {
    renderGuide(guideWith({}), (_url, init) => init?.method === "PATCH" ? Response.json({ error: "down" }, { status: 500 }) : Response.json(guideWith({})));
    const guide = await screen.findByRole("region", { name: "setupGuide.title" });
    await userEvent.click(within(guide).getByRole("button", { name: "setupGuide.skip" }));
    await waitFor(() => expect(fixture.toast.error).toHaveBeenCalledWith("setupGuide.skipFailed"));
    expect(within(guide).getByText("setupGuide.steps.brand.description")).toBeTruthy();
    expect(fixture.telemetry!.events).toEqual([]);
  });

  it("says the first business waits on its owner until they accept", async () => {
    renderGuide(guideWith({ business: "complete" }));
    const guide = await screen.findByRole("region", { name: "setupGuide.title" });
    expect(within(guide).getByText("setupGuide.ownerWaiting")).toBeTruthy();
    cleanup();
    renderGuide(guideWith({ business: "complete" }, true));
    await screen.findByRole("region", { name: "setupGuide.title" });
    expect(screen.queryByText("setupGuide.ownerWaiting")).toBeNull();
  });

  it("shows nothing once every step is done or skipped, and nothing for a member", async () => {
    renderGuide(guideWith({ brand: "complete", demo: "complete", payments: "skipped", package: "skipped", business: "complete", tier: "complete" }));
    await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
    expect(screen.queryByRole("button")).toBeNull();
    expect(fixture.toast.success).not.toHaveBeenCalled();
    cleanup();

    fixture.partner = { ...fixture.partner, role: "member" };
    const { fetchMock } = renderGuide(null);
    await Promise.resolve();
    expect(screen.queryByRole("region")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads the guide itself when the layout couldn't, and again on each page the person opens", async () => {
    const { fetchMock, rerender } = renderGuide(null, () => Response.json(guideWith({})));
    expect(await screen.findByRole("region", { name: "setupGuide.title" })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith("/api/partner/setup?partnerId=partner", expect.anything());
    const reads = () => fetchMock.mock.calls.filter(([url]) => url === "/api/partner/setup?partnerId=partner").length;
    expect(reads()).toBe(1);
    fixture.pathname = "/partner/partner/packages";
    rerender();
    await waitFor(() => expect(reads()).toBe(2));
  });
});
