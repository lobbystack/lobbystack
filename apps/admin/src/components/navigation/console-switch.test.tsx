// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithShell } from "./mobile-test-harness";
import { NavigationSidebar } from "./navigation-sidebar";

vi.mock("next/navigation", () => ({ usePathname: () => "/inbox", useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en" }, t: (key: string) => key.replace(/^\w+:/u, "") }) }));
vi.mock("@/hooks/use-sign-out", () => ({ useSignOut: () => vi.fn() }));
vi.mock("@/components/product-analytics", () => ({ useTelemetry: () => ({ track: vi.fn(), identify: vi.fn(), reset: vi.fn(), setOptOut: vi.fn(), setSensitiveRoute: vi.fn() }) }));

const user = { email: "operator@example.invalid", name: "Operator" };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

/** A business the person opened from the partner console, with the time its open began. */
function asPartnerVisit(client: ReturnType<typeof renderWithShell>["client"], rerender: () => void) {
  client.setQueryData(["businesses"], { businesses: [{ businessId: "business", name: "Tenant name", active: true, role: "business_owner", via: "partner" }] });
  client.setQueryData(["partner-visit", "business"], { openedAt: "2026-12-10T10:00:00.000Z" });
  rerender();
}

describe("the sidebar's partner console row", () => {
  beforeEach(() => {
    window.innerWidth = 1440;
    vi.stubGlobal("EventSource", class { addEventListener() {} removeEventListener() {} close() {} });
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  });

  it("shows under the switcher for a partner member, outside the account menu", async () => {
    renderWithShell(() => <NavigationSidebar partnerConsole user={user} />);
    const link = screen.getByRole("link", { name: "sidebar.partnerConsole" });
    expect(link.getAttribute("href")).toBe("/partner");
    expect(link.closest("[data-sidebar=header]")).not.toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /operator@example.invalid/ }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByText("sidebar.partnerConsole")).toBeNull();
  });

  it("doesn't show for someone with no partner membership", () => {
    renderWithShell(() => <NavigationSidebar user={user} />);
    expect(screen.queryByRole("link", { name: "sidebar.partnerConsole" })).toBeNull();
  });

  it("ends the open of a partner's business as the person goes back to the console", async () => {
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    const { client, rerender } = renderWithShell(() => <NavigationSidebar partnerConsole user={user} />);
    asPartnerVisit(client, rerender);
    const link = screen.getByRole("link", { name: "sidebar.partnerConsole" });
    link.addEventListener("click", (event) => event.preventDefault());
    await userEvent.click(link);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/partner/businesses/leave", expect.objectContaining({ method: "POST", body: JSON.stringify({ businessId: "business", openedAt: "2026-12-10T10:00:00.000Z" }) })));
  });
});
