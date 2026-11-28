// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentHandlingSection } from "./agent-handling-section";
import { AgentIdentitySection } from "./agent-identity-section";
import { WorkspaceBusinessSection } from "./workspace-business-section";

/** The agent's sections and the workspace's business details, together, as the agent and workspace pages show them. */
function AgentSettingsSections({ businessId, canManageTenant }: { businessId: string; canManageTenant: boolean }) {
  const props = { agentId: "agent-1", businessId, canManage: canManageTenant };
  return <><AgentIdentitySection {...props} /><AgentHandlingSection {...props} /><WorkspaceBusinessSection businessId={businessId} canManage={canManageTenant} /></>;
}
import { createRecordedBrowserTelemetry } from "@/lib/telemetry-testing";
import { toast } from "sonner";

const telemetryRef = vi.hoisted(() => ({ current: null as ReturnType<typeof createRecordedBrowserTelemetry> | null }));
vi.mock("@/components/product-analytics", () => ({ useTelemetry: () => telemetryRef.current!.telemetry }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en" }, t: (key: string, options?: { field?: string }) => options?.field ? `${key}:${options.field}` : key }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const clients: QueryClient[] = [];
beforeEach(() => {
  telemetryRef.current = createRecordedBrowserTelemetry();
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});
afterEach(() => { cleanup(); clients.forEach((client) => client.clear()); clients.length = 0; vi.unstubAllGlobals(); vi.clearAllMocks(); });

function setup(profile: Record<string, unknown> | null = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  clients.push(client);
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") return Response.json({ ok: true });
    return Response.json({ business: { defaultLocale: "en", timezone: "America/Toronto" }, profile: profile && { id: "agent-1", greeting: "Hi there", summary: "Clinic uses LobbyStack to answer calls.", summarySource: "placeholder", transferNumber: null, transferMode: "none", appointmentChangePolicy: null, ...profile } });
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<QueryClientProvider client={client}><AgentSettingsSections businessId="business" canManageTenant /></QueryClientProvider>);
  return fetchMock;
}

// An agent's rows turn on once the workspace read brings the default agent's ID.
async function enabled(name: string) {
  const button = await screen.findByRole("button", { name });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  return button;
}

function lastPatch(fetchMock: ReturnType<typeof setup>) {
  const patch = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH").at(-1);
  return { url: String(patch?.[0]), body: JSON.parse(String(patch?.[1]?.body)) as Record<string, unknown> };
}

describe("agent settings telemetry", () => {
  it("records settings_saved for the greeting once the profile persists", async () => {
    const fetchMock = setup();
    await userEvent.click(await enabled("agent:actions.editField:agent:fields.greeting.label"));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "agent:actions.save" }));
    await waitFor(() => telemetryRef.current!.expectEvent("web.agent.settings_saved", { businessId: "business", setting: "greeting" }));
    expect(lastPatch(fetchMock)).toEqual({ url: "/api/agents/agent-1?businessId=business", body: { businessId: "business", greeting: "Hi there" } });
  });

  it("saves the agent's name to the agent", async () => {
    const fetchMock = setup({ name: "Default agent" });
    await userEvent.click(await enabled("agent:actions.editField:agent:fields.name.label"));
    const field = within(await screen.findByRole("dialog")).getByRole("textbox", { name: "agent:fields.name.label" });
    await userEvent.clear(field);
    await userEvent.type(field, "Evenings");
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "agent:actions.save" }));
    await waitFor(() => telemetryRef.current!.expectEvent("web.agent.settings_saved", { businessId: "business", setting: "name" }));
    expect(lastPatch(fetchMock)).toEqual({ url: "/api/agents/agent-1?businessId=business", body: { businessId: "business", name: "Evenings" } });
  });

  it("saves the workspace's language through the workspace, not the agent", async () => {
    const fetchMock = setup();
    const select = await screen.findByRole("combobox", { name: "agent:fields.defaultLocale.label" });
    await userEvent.click(select);
    await userEvent.click(await screen.findByRole("option", { name: "common:callerLanguage.fr" }));
    await waitFor(() => telemetryRef.current!.expectEvent("web.agent.settings_saved", { businessId: "business", setting: "default_locale" }));
    expect(lastPatch(fetchMock)).toEqual({ url: "/api/agent?businessId=business", body: { businessId: "business", locale: "fr" } });
  });

  it("saves staff answers first and records settings_saved for it", async () => {
    const fetchMock = setup({ transferNumber: "+14165550100" });
    await userEvent.click(await enabled("agent:staffFirst.setUp"));
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.click(dialog.getByRole("radio", { name: "agent:staffFirst.mode.options.always" }));
    await userEvent.click(dialog.getByRole("button", { name: "agent:staffFirst.save" }));
    await waitFor(() => telemetryRef.current!.expectEvent("web.agent.settings_saved", { businessId: "business", setting: "staff_first" }));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ businessId: "business", staffFirstMode: "always", staffFirstNumber: "+14165550100", staffFirstRingSeconds: 15, staffFirstMessage: null, staffFirstHandoverMessage: null });
  });

  it("saves the booking mode and records settings_saved for it", async () => {
    const fetchMock = setup();
    const select = await screen.findByRole("combobox", { name: "agent:booking.mode.label" });
    await waitFor(() => expect(select.hasAttribute("data-disabled")).toBe(false));
    await userEvent.click(select);
    await userEvent.click(await screen.findByRole("option", { name: "agent:booking.mode.options.request" }));
    await waitFor(() => telemetryRef.current!.expectEvent("web.agent.settings_saved", { businessId: "business", setting: "booking_mode" }));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ businessId: "business", bookingMode: "request" });
  });

  it("saves the voice and records settings_saved for it", async () => {
    const fetchMock = setup();
    const change = await screen.findByRole("button", { name: "agent:fields.voice.change" });
    await waitFor(() => expect((change as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(change);
    await userEvent.click(await screen.findByRole("button", { name: /^Cedar/ }));
    await userEvent.click(screen.getByRole("button", { name: "fields.voice.dialog.use" }));
    await waitFor(() => telemetryRef.current!.expectEvent("web.agent.settings_saved", { businessId: "business", setting: "voice" }));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ businessId: "business", voice: "cedar" });
  });

  // AI writes the profile from the knowledge, so the page only shows it.
  it("shows the business profile read-only, with no edit control", async () => {
    const profile = "Maple Family Clinic is a family practice in Toronto.\nPlans and prices:\nA checkup costs $80.";
    const fetchMock = setup({ summary: profile, summarySource: "generated" });
    const view = await screen.findByRole("button", { name: "agent:fields.profile.viewLabel:agent:fields.profile.label" });
    expect(screen.getByText("agent:fields.profile.label")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^agent:actions\.editField:agent:fields\.(summary|profile)\.label$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "agent:actions.editField:agent:fields.profile.label" })).toBeNull();
    await userEvent.click(view);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/A checkup costs \$80\./).textContent).toBe(profile);
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "agent:actions.save" })).toBeNull();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
  });

  it("shows no profile while it's the sign-up placeholder", async () => {
    setup();
    expect(await screen.findByText("agent:fields.profile.empty")).toBeTruthy();
    expect(screen.queryByText(/uses LobbyStack/)).toBeNull();
    expect(screen.queryByRole("button", { name: /fields\.profile\.viewLabel/ })).toBeNull();
  });
});

describe("business timezone", () => {
  async function timezonePicker() {
    const picker = await screen.findByLabelText("agent:fields.timezone.label") as HTMLButtonElement;
    await waitFor(() => expect(picker.disabled).toBe(false));
    return picker;
  }

  // Opens the picker, searches by city and picks the matching zone.
  async function pickZone(picker: HTMLElement, city: string) {
    await userEvent.click(picker);
    await userEvent.type(await screen.findByPlaceholderText("agent:fields.timezone.search"), city);
    await userEvent.click(await screen.findByRole("option", { name: new RegExp(`^${city} \\(`) }));
  }

  it("lists zones worldwide by region, saves the one picked and records settings_saved for it", async () => {
    const fetchMock = setup();
    const picker = await timezonePicker();
    expect(picker.textContent).toMatch(/^Toronto \(/);
    await userEvent.click(picker);
    expect(await screen.findByText("agent:fields.timezone.regions.europe")).toBeTruthy();
    expect(screen.getByText("agent:fields.timezone.regions.asia")).toBeTruthy();
    expect(screen.getByRole("option", { name: /^Tokyo \(/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /^UTC/ })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    await pickZone(picker, "Belgrade");
    await waitFor(() => telemetryRef.current!.expectEvent("web.agent.settings_saved", { businessId: "business", setting: "timezone" }));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ businessId: "business", timezone: "Europe/Belgrade" });
  });

  it("keeps unsaved drafts on the page after saving", async () => {
    const fetchMock = setup();
    // A server that keeps the saved zone, so a refetch would return changed settings.
    const get = fetchMock.getMockImplementation()!;
    let saved = "America/Toronto";
    fetchMock.mockImplementation(async (url, init) => {
      if (init?.method === "PATCH") { saved = JSON.parse(String(init.body)).timezone ?? saved; return Response.json({ ok: true }); }
      const body = await (await get(url, init)).json();
      return Response.json({ ...body, business: { ...body.business, timezone: saved } });
    });
    await userEvent.type(await screen.findByRole("textbox", { name: "" }), "4165550100");
    await pickZone(await timezonePicker(), "Belgrade");
    await waitFor(() => telemetryRef.current!.expectEvent("web.agent.settings_saved", { businessId: "business", setting: "timezone" }));
    await userEvent.click(screen.getByRole("button", { name: "agent:actions.save" }));
    await waitFor(() => telemetryRef.current!.expectEvent("web.agent.settings_saved", { businessId: "business", setting: "transfer_number" }));
    const patch = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH").at(-1);
    expect(JSON.parse(String(patch?.[1]?.body)).transferNumber).toMatch(/4165550100$/);
  });

  it("offers the business's zone even before it has an agent profile", async () => {
    setup(null);
    expect((await timezonePicker()).textContent).toMatch(/^Toronto \(/);
  });

  it("puts the saved zone back and says so when the save fails", async () => {
    const fetchMock = setup();
    const get = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => init?.method === "PATCH" ? Response.json({ error: "Failed" }, { status: 500 }) : await get(url, init));
    const picker = await timezonePicker();
    await pickZone(picker, "Vancouver");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("agent:actions.saveFailed"));
    await waitFor(() => expect(picker.textContent).toMatch(/^Toronto \(/));
  });
});
