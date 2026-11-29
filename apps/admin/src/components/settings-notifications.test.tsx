// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveNotificationSettingsSurface } from "./live-notification-settings-surface";
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en", resolvedLanguage: "en" }, t: (key: string) => key }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
const branding = vi.hoisted(() => ({ partner: null as null | { name: string } }));
vi.mock("./branding-provider", () => ({ useBranding: () => branding }));
const clients: QueryClient[] = [];
beforeEach(() => { Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => null }); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} }); });
afterEach(async () => {
  cleanup();
  // input-otp schedules short timers that can fire after jsdom tears down.
  await new Promise(resolve => setTimeout(resolve, 60));
  clients.forEach(client => client.clear()); clients.length = 0; vi.unstubAllGlobals();
});
function setup(reason: "phone_unverified" | "sender_missing" | null = null, widgetOnly = false, smsConsent = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }); clients.push(client);
  client.setQueryData(["businesses"], { businesses: [{ businessId: "business-1", active: true }] });
  let preferences = { emailEnabled: true, smsEnabled: false, smsConsent, canUseSms: reason === null, smsUnavailableReason: reason, eventPreferences: Object.fromEntries(["callCompleted", "voiceMessage", "appointmentBooked", "appointmentChanged", "pausedSms", "widgetChat", "liveChatRequest", "smsFailed", "calendarSync", "transferFailed", "aiReplyFailed", "webhookDisabled"].map(key => [key, { email: true, sms: false }])), dailySummaryEnabled: false, dailySummarySendTime: null };
  client.setQueryData(["notification-preferences", "business-1"], preferences);
  let marketing = { subscribed: true };
  client.setQueryData(["marketing-email-preference"], marketing);
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    // The server records consent and turns SMS on when it approves the code.
    if (url.startsWith("/api/account/phone-verification/check")) { preferences = { ...preferences, smsEnabled: true, smsConsent: true, canUseSms: true, smsUnavailableReason: null }; return Response.json({ approved: true, status: "approved" }); }
    if (url.startsWith("/api/account/phone-verification") && init?.method === "POST") return Response.json({ attemptId: "attempt-1", phoneE164: "+14165550123" }, { status: 202 });
    if (url.startsWith("/api/account/phone-verification")) return Response.json({ attempt: { id: "attempt-1", status: "sent" } });
    if (url === "/api/preferences/marketing-emails") { if (init?.method === "PATCH") marketing = JSON.parse(String(init.body)); return Response.json(marketing); }
    if (init?.method === "PUT") { preferences = { ...preferences, ...JSON.parse(String(init.body)) }; return Response.json({ ok: true }); }
    return Response.json(preferences);
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<QueryClientProvider client={client}><LiveNotificationSettingsSurface widgetOnly={widgetOnly} /></QueryClientProvider>);
  return fetchMock;
}
describe("original notification controls", () => {
  it("preserves the original channels and keeps widget controls in widget settings", async () => {
    setup();
    expect(await screen.findByRole("switch", { name: "notifications.sources.email.title" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "notifications.sources.sms.title" })).toBeTruthy();
    expect(screen.queryByText("notifications.events.widgetChat.title")).toBeNull();
    expect(screen.queryByText("notifications.events.liveChatRequest.title")).toBeNull();
    expect(screen.queryByText(/browser/i)).toBeNull();
  });
  it("lists answered calls first among the communication alerts", async () => {
    setup();
    expect(await screen.findByText("notifications.events.callCompleted.title")).toBeTruthy();
    const rows = [...document.querySelectorAll("tbody")[0]!.querySelectorAll("tr")].map((row) => row.textContent ?? "");
    expect(rows[0]).toContain("notifications.events.callCompleted.title");
    expect(rows[1]).toContain("notifications.events.voiceMessage.title");
  });
  it("lists every alert outside the widget view: bookings with the communication alerts, reply failures with the issues", async () => {
    setup();
    expect(await screen.findByText("notifications.events.callCompleted.title")).toBeTruthy();
    const [communication, issues] = [...document.querySelectorAll("tbody")].map((body) => [...body.querySelectorAll("tr")].map((row) => row.textContent ?? ""));
    expect(communication!.map((row) => row.match(/notifications\.events\.(\w+)\.title/)?.[1])).toEqual(["callCompleted", "voiceMessage", "appointmentBooked", "appointmentChanged", "pausedSms"]);
    expect(issues!.map((row) => row.match(/notifications\.events\.(\w+)\.title/)?.[1])).toEqual(["smsFailed", "calendarSync", "transferFailed", "aiReplyFailed", "webhookDisabled"]);
  });
  it("exposes widget notification controls in the excluded widget view", async () => {
    setup(null, true);
    expect(await screen.findByText("notifications.events.widgetChat.title")).toBeTruthy();
    expect(screen.getByText("notifications.events.liveChatRequest.title")).toBeTruthy();
    expect(screen.queryByText("notifications.events.voiceMessage.title")).toBeNull();
  });
  it("disables SMS when the workspace has no alert sender", async () => {
    const fetchMock = setup("sender_missing");
    const sms = await screen.findByRole("switch", { name: "notifications.sources.sms.title" });
    expect(sms.hasAttribute("data-disabled")).toBe(true);
    await userEvent.click(sms);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("verifies an unverified phone, then turns SMS on with the consent shown at the phone step", async () => {
    const fetchMock = setup("phone_unverified");
    const sms = await screen.findByRole("switch", { name: "notifications.sources.sms.title" });
    expect(sms.hasAttribute("data-disabled")).toBe(false);
    expect(screen.getByText("notifications.sources.sms.description")).toBeTruthy();
    await userEvent.click(sms);
    expect(await screen.findByText("notifications.phoneVerification.phone.title")).toBeTruthy();
    expect(screen.getByText("notifications.phoneVerification.phone.consent")).toBeTruthy();
    await userEvent.type(screen.getByLabelText("notifications.phoneVerification.fields.mobileNumber"), "+14165550123");
    await userEvent.click(screen.getByRole("button", { name: "notifications.phoneVerification.sendCode" }));
    expect(await screen.findByText("notifications.phoneVerification.code.title")).toBeTruthy();
    const start = fetchMock.mock.calls.find(([url, init]) => url.startsWith("/api/account/phone-verification?") && init?.method === "POST");
    expect(start?.[0]).toBe("/api/account/phone-verification?businessId=business-1");
    expect(JSON.parse(String(start?.[1]?.body))).toEqual({ phoneNumber: "+14165550123", locale: "en" });
    await userEvent.type(screen.getByRole("textbox"), "123456");
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.startsWith("/api/account/phone-verification/check"))).toBe(true));
    const check = fetchMock.mock.calls.find(([url]) => url.startsWith("/api/account/phone-verification/check"));
    expect(JSON.parse(String(check?.[1]?.body))).toEqual({ attemptId: "attempt-1", code: "123456" });
    await waitFor(() => expect(screen.getByRole("switch", { name: "notifications.sources.sms.title" }).getAttribute("aria-checked")).toBe("true"));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url, init]) => url.startsWith("/api/notification-preferences") && !init?.method).length).toBeGreaterThan(0));
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
    expect(screen.getByRole("switch", { name: "notifications.sources.sms.title" }).getAttribute("aria-checked")).toBe("true");
  });
  it("leaves SMS off when the operator closes the phone dialog", async () => {
    const fetchMock = setup("phone_unverified");
    await userEvent.click(await screen.findByRole("switch", { name: "notifications.sources.sms.title" }));
    await userEvent.click(await screen.findByRole("button", { name: "notifications.phoneVerification.cancel" }));
    await waitFor(() => expect(screen.queryByText("notifications.phoneVerification.phone.title")).toBeNull());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("switch", { name: "notifications.sources.sms.title" }).getAttribute("aria-checked")).toBe("false");
  });
  it("asks a verified operator without consent on record to confirm it, without a new code", async () => {
    const fetchMock = setup();
    await userEvent.click(await screen.findByRole("switch", { name: "notifications.sources.sms.title" }));
    expect(await screen.findByText("notifications.phoneVerification.confirm.consent")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "notifications.phoneVerification.confirm.turnOn" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
    expect(fetchMock.mock.calls.some(([url]) => url.startsWith("/api/account/phone-verification"))).toBe(false);
    const mutation = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(JSON.parse(String(mutation?.[1]?.body))).toMatchObject({ smsEnabled: true, smsConsent: true });
  });
  it("turns SMS on with no extra step when consent is already on record", async () => {
    const fetchMock = setup(null, false, true);
    await userEvent.click(await screen.findByRole("switch", { name: "notifications.sources.sms.title" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const mutation = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(JSON.parse(String(mutation?.[1]?.body))).toMatchObject({ smsEnabled: true, smsConsent: true });
    await waitFor(() => expect(screen.getByRole("switch", { name: "notifications.sources.sms.title" }).getAttribute("aria-checked")).toBe("true"));
  });
});
describe("notification loading state", () => {
  const skeletons = () => document.querySelectorAll('[data-slot="skeleton"]').length;
  function renderPending({ workspace, widgetOnly = false }: { workspace: boolean; widgetOnly?: boolean }) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); clients.push(client);
    if (workspace) client.setQueryData(["businesses"], { businesses: [{ businessId: "business-1", active: true }] });
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    render(<QueryClientProvider client={client}><LiveNotificationSettingsSurface widgetOnly={widgetOnly} /></QueryClientProvider>);
  }

  it.each([["the workspace", false], ["the saved preferences", true]])("shows the four sections as placeholders, titles and rows included, while %s load", (_, workspace) => {
    renderPending({ workspace });
    // The sources, the communication events, the system issues and marketing emails.
    expect(document.querySelectorAll("section").length).toBe(4);
    for (const title of ["notifications.sources.title", "notifications.communication.title", "notifications.systemIssues.title", "notifications.marketing.title", "notifications.marketing.label", "notifications.marketing.description"]) expect(screen.getByText(title).className).toContain("invisible");
    expect(document.querySelectorAll("tbody tr").length).toBe(5 + 5);
    expect(document.querySelectorAll("tbody")[0]?.getAttribute("aria-busy")).toBe("true");
    expect(skeletons()).toBe(57);
    expect(document.querySelectorAll("section")[3]?.getAttribute("aria-busy")).toBe("true");
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("shows only the sources and the widget events as placeholders in the widget view", () => {
    renderPending({ workspace: true, widgetOnly: true });
    expect(document.querySelectorAll("section").length).toBe(2);
    expect(document.querySelectorAll("tbody tr").length).toBe(2);
    expect(skeletons()).toBe(18);
    expect(screen.queryByText("notifications.systemIssues.title")).toBeNull();
  });

  it("turns all the sections real together once the preferences have loaded", () => {
    setup();
    expect(skeletons()).toBe(0);
    expect(screen.getAllByRole("switch").length).toBe(3);
    expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0);
  });
});
describe("marketing emails", () => {
  afterEach(() => { branding.partner = null; });

  it("turns the person's marketing emails off and back on", async () => {
    const fetchMock = setup();
    const toggle = await screen.findByRole("switch", { name: "notifications.marketing.label" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await userEvent.click(toggle);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/preferences/marketing-emails", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ subscribed: false }) })));
    await waitFor(() => expect(screen.getByRole("switch", { name: "notifications.marketing.label" }).getAttribute("aria-checked")).toBe("false"));
    await userEvent.click(screen.getByRole("switch", { name: "notifications.marketing.label" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/preferences/marketing-emails", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ subscribed: true }) })));
    await waitFor(() => expect(screen.getByRole("switch", { name: "notifications.marketing.label" }).getAttribute("aria-checked")).toBe("true"));
  });

  it("isn't offered on a partner's pages or in the widget view, which get none of the host's marketing", async () => {
    branding.partner = { name: "Bright Desk" };
    setup();
    expect(await screen.findByRole("switch", { name: "notifications.sources.email.title" })).toBeTruthy();
    expect(screen.queryByText("notifications.marketing.title")).toBeNull();
    cleanup();
    branding.partner = null;
    setup(null, true);
    expect(await screen.findByText("notifications.events.widgetChat.title")).toBeTruthy();
    expect(screen.queryByText("notifications.marketing.title")).toBeNull();
  });
});
