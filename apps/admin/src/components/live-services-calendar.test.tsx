// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LiveServicesSurface } from "./live-services-surface";

vi.mock("next/navigation", () => ({ usePathname: () => "/agent/services", useSearchParams: () => new URLSearchParams(), useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en", resolvedLanguage: "en" }, t: (key: string) => key }) }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const base = { slug: "x", bookable: true, durationMinutes: 30, priceType: "fixed", priceMinor: 5000, priceMaxMinor: null, discountPercent: 0, active: true, createdAt: "2026-09-01T12:00:00Z" };
const services = [
  { ...base, id: "demo", slug: "product-demo", name: "Product demo", description: "A tour of the product.", calendarProvider: "Cal.com" },
  { ...base, id: "cut", slug: "haircut", name: "Haircut", description: null, calendarProvider: null },
  { ...base, id: "pads", slug: "brake-pads", name: "Brake pads", bookable: false, durationMinutes: null, description: "Front ceramic set.", calendarProvider: null },
];

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["businesses"], { businesses: [{ businessId: "business", active: true, role: "business_owner" }] });
  client.setQueryData(["catalog", "business"], { services, currency: "USD" });
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ services, currency: "USD" }));
  vi.stubGlobal("fetch", fetchMock);
  render(<QueryClientProvider client={client}><LiveServicesSurface /></QueryClientProvider>);
  return fetchMock;
}

// Cal.com and Calendly event types set a linked service's name, length and description.
describe("a service a calendar event type books", () => {
  it("names its calendar, and shows the synced fields and bookable switch read-only", async () => {
    const fetchMock = setup();
    expect(within(screen.getByText("Product demo").closest("tr")!).getByText("Cal.com")).toBeTruthy();
    expect(within(screen.getByText("Haircut").closest("tr")!).queryByText("Cal.com")).toBeNull();

    await userEvent.click(screen.getByText("Product demo"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Cal.com")).toBeTruthy();
    expect((within(dialog).getByLabelText("sections.services.fields.title.label") as HTMLInputElement).disabled).toBe(true);
    expect((within(dialog).getByLabelText("sections.services.fields.content.label") as HTMLTextAreaElement).disabled).toBe(true);
    expect((within(dialog).getByLabelText("sections.services.fields.duration.label") as HTMLButtonElement).disabled).toBe(true);
    const bookableSwitch = within(dialog).getByRole("switch", { name: "sections.services.fields.bookable.label" });
    expect(bookableSwitch.getAttribute("aria-checked")).toBe("true");
    expect(bookableSwitch.hasAttribute("disabled") || bookableSwitch.getAttribute("aria-disabled") === "true").toBe(true);

    // Saving sends only what the business sets: the price and whether it's on.
    await userEvent.click(within(dialog).getByRole("button", { name: "actions.save" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")!;
    const body = JSON.parse(String((patch[1] as RequestInit).body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty("name");
    expect(body).not.toHaveProperty("bookable");
    expect(body).not.toHaveProperty("durationMinutes");
    expect(body).not.toHaveProperty("description");
    expect(body).toMatchObject({ active: true, priceMinor: 5000 });
  });
});

describe("price-only items", () => {
  it("shows a Price only badge in the table and hides duration when Can be booked is turned off", async () => {
    const fetchMock = setup();
    expect(within(screen.getByText("Brake pads").closest("tr")!).getByText("sections.services.priceOnly")).toBeTruthy();
    expect(within(screen.getByText("Haircut").closest("tr")!).queryByText("sections.services.priceOnly")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "sections.services.addKnowledge" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("sections.services.fields.duration.label")).toBeTruthy();

    await userEvent.type(within(dialog).getByLabelText("sections.services.fields.title.label"), "Diagnostic fee");
    await userEvent.click(within(dialog).getByRole("switch", { name: "sections.services.fields.bookable.label" }));
    expect(within(dialog).queryByLabelText("sections.services.fields.duration.label")).toBeNull();

    await userEvent.click(within(dialog).getByRole("button", { name: "actions.add" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "POST")).toBe(true));
    const post = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "POST")!;
    const body = JSON.parse(String((post[1] as RequestInit).body)) as Record<string, unknown>;
    expect(body).toMatchObject({ name: "Diagnostic fee", bookable: false, durationMinutes: null, active: true });
  });
});
