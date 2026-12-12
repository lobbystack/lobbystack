// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "fr", resolvedLanguage: "fr" }, t: (key: string, options?: { date?: string; name?: string }) => [key, options?.date ?? options?.name].filter(Boolean).join(":") }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("./live-notification-settings-surface", () => ({ LiveNotificationSettingsSurface: () => null }));

import { LiveWidgetSettingsSurface, websiteOrigins } from "./live-widget-settings-surface";

const clients: QueryClient[] = [];
const agent = (id: string, isDefault: boolean) => ({ id, name: id, isDefault, paused: false, phoneNumbers: 0, widgetKeys: 0, instagramAccounts: 0, createdAt: "2026-09-23T12:00:00.000Z", updatedAt: "2026-09-23T12:00:00.000Z" });
// agent-1 is the business's default agent.
const agents = [agent("agent-1", true), agent("agent-2", false)];
const savedKey = { id: "widget", key: "wk_live_saved", label: "Website", status: "active", allowedOrigins: ["https://a.com"], config: {}, lastUsedAt: null, createdAt: "2026-09-23T12:00:00.000Z" };

function setup(keys: Array<Record<string, unknown>> = [], agentId?: string, startAdding = false, websiteUrl?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  clients.push(client);
  const businesses = [{ businessId: "business", name: "Acme", active: true, ...(websiteUrl ? { websiteUrl } : {}) }];
  client.setQueryData(["businesses"], { businesses });
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    // A partner's business has no billing, so the page must not need it.
    if (url.includes("/api/billing")) return Response.json({ error: "You can't do that in this business." }, { status: 403 });
    if (url.includes("/api/agents")) return Response.json(agents);
    if (url.includes("/api/widget-keys") && init?.method === "POST") return Response.json({ ok: true, key: { id: "created", key: "wk_live_created" } });
    if (url.includes("/api/widget-keys") && init?.method === "PATCH") return Response.json({ ok: true });
    if (url.includes("/api/widget-keys")) return Response.json({ keys });
    return Response.json({ businesses });
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<QueryClientProvider client={client}><LiveWidgetSettingsSurface {...(agentId ? { agentId } : {})} startAdding={startAdding} /></QueryClientProvider>);
  const sent = (method: string) => {
    const call = fetchMock.mock.calls.find(([, init]) => init?.method === method);
    return call ? JSON.parse(String(call[1]!.body)) as Record<string, unknown> & { config: Record<string, unknown> } : undefined;
  };
  return { user: userEvent.setup(), sent, fetchMock };
}

afterEach(() => {
  cleanup();
  clients.forEach(client => client.clear());
  clients.length = 0;
  vi.unstubAllGlobals();
  vi.mocked(toast.success).mockClear();
});

describe("the website widgets list", () => {
  it("shows the list's skeleton while the widgets load, then offers a new widget from the empty list with no explanation", async () => {
    setup();
    expect(screen.getByRole("status", { name: "widget.keys.loading" }).querySelector("[aria-busy=true]")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "widget:manage.newKey" })).toBeTruthy();
    expect(screen.getByText("widget.keys.empty")).toBeTruthy();
    expect(screen.queryByText("widget.create.description")).toBeNull();
  });

  it("offers a new key at a business without billing, such as a partner's at full access, from the key list alone", async () => {
    const { fetchMock } = setup([savedKey]);
    expect(await screen.findByRole("button", { name: "widget:manage.newKey" })).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/billing"))).toBe(false);
  });
});

describe("creating a widget key", () => {
  it("starts a new key with the business's website, and creates it on the first click", async () => {
    const { user, sent } = setup([], undefined, false, "https://www.acme.example/contact?ref=1");
    await user.click(await screen.findByRole("button", { name: "widget:manage.newKey" }));
    const dialog = screen.getByRole("dialog");
    expect((within(dialog).getByLabelText("widget.fields.origins") as HTMLInputElement).value).toBe("https://www.acme.example, https://acme.example");
    await user.click(within(dialog).getByRole("button", { name: "widget.create.action" }));
    expect(await screen.findByText("widget.created.title")).toBeTruthy();
    expect(sent("POST")).toMatchObject({ allowedOrigins: ["https://www.acme.example", "https://acme.example"] });
  });

  it("reads a website saved without a scheme as https", async () => {
    const { user } = setup([], undefined, false, "acme.example");
    await user.click(await screen.findByRole("button", { name: "widget:manage.newKey" }));
    expect((within(screen.getByRole("dialog")).getByLabelText("widget.fields.origins") as HTMLInputElement).value).toBe("https://acme.example, https://www.acme.example");
  });

  it("adds the www or bare twin of a site's own host, and nothing to a deeper host, an address or localhost", () => {
    expect(websiteOrigins("https://acme.example:8443/x")).toBe("https://acme.example:8443, https://www.acme.example:8443");
    expect(websiteOrigins("http://www.acme.co.uk")).toBe("http://www.acme.co.uk, http://acme.co.uk");
    expect(websiteOrigins("https://shop.acme.example")).toBe("https://shop.acme.example");
    expect(websiteOrigins("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(websiteOrigins("http://localhost:3000")).toBe("http://localhost:3000");
    expect(websiteOrigins("")).toBeNull();
  });

  it("keeps a saved key's own websites when editing, whatever the business's website", async () => {
    const { user } = setup([savedKey], undefined, false, "https://www.acme.example");
    await user.click(await screen.findByRole("button", { name: "widget:manage.edit" }));
    expect((within(screen.getByRole("dialog")).getByLabelText("widget.fields.origins") as HTMLInputElement).value).toBe("https://a.com");
  });

  it("marks the websites field when it's empty, and sends nothing", async () => {
    const { user, fetchMock } = setup();
    await user.click(await screen.findByRole("button", { name: "widget:manage.newKey" }));
    const dialog = screen.getByRole("dialog");
    const field = within(dialog).getByLabelText("widget.fields.origins");
    expect(field.getAttribute("aria-invalid")).toBeNull();
    const create = within(dialog).getByRole("button", { name: "widget.create.action" });
    expect((create as HTMLButtonElement).disabled).toBe(false);
    await user.click(create);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(within(dialog).getByText("widget.fields.originsRequired")).toBeTruthy();
    expect(field.getAttribute("aria-describedby")).toBe(within(dialog).getByText("widget.fields.originsRequired").id);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    // Typing an address and trying again creates the key.
    await user.type(field, "https://shop.example");
    await user.click(create);
    expect(await screen.findByText("widget.created.title")).toBeTruthy();
  });

  it("creates the key from the dialog, shows its snippet, and starts the next one over", async () => {
    const { user, sent } = setup();
    await user.click(await screen.findByRole("button", { name: "widget:manage.newKey" }));
    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByLabelText("widget.fields.origins"), "https://shop.example");
    await user.type(within(dialog).getByLabelText("widget.fields.title"), "Ask the shop");
    await user.selectOptions(within(dialog).getByLabelText("widget.fields.position"), "bottom-left");
    // The preview follows the form.
    expect(within(dialog).getAllByText("Ask the shop").length).toBeGreaterThan(0);
    await user.click(within(dialog).getByRole("button", { name: "widget.create.action" }));

    expect(await screen.findByText("widget.created.title")).toBeTruthy();
    expect(screen.getByText(/embed\.js\?key=wk_live_created" data-widget-key="wk_live_created"/)).toBeTruthy();
    expect(sent("POST")).toMatchObject({ allowedOrigins: ["https://shop.example"], config: { title: "Ask the shop", position: "bottom-left", color: "#18181b", leadForm: { enabled: false }, liveChat: { enabled: false } } });

    await user.click(screen.getByRole("button", { name: "widget.created.done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(screen.getByRole("button", { name: "widget:manage.newKey" }));
    expect((screen.getByLabelText("widget.fields.title") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("widget.fields.position") as HTMLSelectElement).value).toBe("bottom-right");
  });

  it("asks for the lead form's options only once the form is on", async () => {
    const { user, sent } = setup();
    await user.click(await screen.findByRole("button", { name: "widget:manage.newKey" }));
    expect(screen.queryByLabelText("widget.fields.requireEmail")).toBeNull();
    await user.click(screen.getByRole("switch", { name: "widget.fields.leadEnabled" }));
    await user.click(screen.getByRole("checkbox", { name: "widget.fields.requireEmail" }));
    await user.type(screen.getByLabelText("widget.fields.origins"), "https://shop.example");
    await user.click(screen.getByRole("button", { name: "widget.create.action" }));
    await waitFor(() => expect(sent("POST")?.config.leadForm).toEqual({ enabled: true, requireEmail: true, requirePhone: false, showBeforeChat: false }));
  });
});

describe("one agent's widgets", () => {
  it("lists only the agent's keys, and a new key answers as that agent", async () => {
    const { user, sent } = setup([{ ...savedKey, agentId: "agent-2" }, { ...savedKey, id: "other", label: "Other site", agentId: "agent-1" }], "agent-2");
    expect(await screen.findByText("Website")).toBeTruthy();
    expect(screen.queryByText("Other site")).toBeNull();
    await user.click(screen.getByRole("button", { name: "widget:manage.newKey" }));
    await user.type(screen.getByLabelText("widget.fields.origins"), "https://shop.example");
    await user.click(screen.getByRole("button", { name: "widget.create.action" }));
    await waitFor(() => expect(sent("POST")?.agentId).toBe("agent-2"));
  });

  it("lists a key that names no agent on the default agent's page, as its Channels page does", async () => {
    setup([{ ...savedKey, agentId: null, label: "Older site" }, { ...savedKey, id: "other", label: "Other site", agentId: "agent-2" }], "agent-1");
    expect(await screen.findByText("Older site")).toBeTruthy();
    expect(screen.queryByText("Other site")).toBeNull();
    expect(screen.queryByText("widget.keys.empty")).toBeNull();
  });

  it("leaves a key that names no agent off another agent's page", async () => {
    setup([{ ...savedKey, agentId: null, label: "Older site" }], "agent-2");
    expect(await screen.findByText("widget.keys.empty")).toBeTruthy();
    expect(screen.queryByText("Older site")).toBeNull();
  });

  it("opens the new widget form when the agent's Channels page asks", async () => {
    window.history.replaceState(null, "", "/agents/agent-2/channels/widget?add=1");
    setup([], "agent-2", true);
    expect(await screen.findByLabelText("widget.fields.origins")).toBeTruthy();
    // It opens once, so a reload shows the list.
    await waitFor(() => expect(window.location.search).toBe(""));
    expect(window.location.pathname).toBe("/agents/agent-2/channels/widget");
  });
});

describe("a saved widget key", () => {
  it("saves an edit, closes the dialog, and says when its look reaches the website", async () => {
    const { user, sent } = setup([savedKey]);
    await user.click(await screen.findByRole("button", { name: "widget:manage.edit" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("widget.keys.appearanceHint")).toBeTruthy();
    await user.type(within(dialog).getByLabelText("widget.fields.greeting"), "Hello there");
    await user.click(within(dialog).getByRole("button", { name: "widget.keys.save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("widget.keys.saved");
    expect(sent("PATCH")).toMatchObject({ label: "Website", allowedOrigins: ["https://a.com"], config: { greeting: "Hello there" } });
  });

  it("copies a saved key's snippet from its card, and shows it while editing", async () => {
    const { user } = setup([savedKey]);
    // user-event puts its own clipboard on navigator.
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    const snippet = `<script src="${window.location.origin}/embed.js?key=wk_live_saved" data-widget-key="wk_live_saved" defer></script>`;
    await user.click(await screen.findByRole("button", { name: "widget:manage.copySnippet" }));
    expect(writeText).toHaveBeenCalledWith(snippet);
    expect(await screen.findByText("widget.keys.snippetCopied")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "widget:manage.edit" }));
    expect(within(screen.getByRole("dialog")).getByText(snippet)).toBeTruthy();
  });

  it("explains why an older key has no snippet, and offers nothing on a revoked key", async () => {
    const { user } = setup([
      { ...savedKey, id: "older", key: null, label: "Older" },
      { ...savedKey, id: "revoked", key: null, label: "Gone", status: "revoked", allowedOrigins: ["https://b.com"] },
    ]);
    expect(await screen.findByText("Gone")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "widget:manage.copySnippet" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "widget:manage.edit" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "widget:manage.edit" }));
    expect(within(screen.getByRole("dialog")).getByText("widget.keys.noSnippet")).toBeTruthy();
  });

  it("lists revoked keys after the others", async () => {
    setup([{ ...savedKey, id: "revoked", label: "Gone", status: "revoked" }, { ...savedKey, id: "live", label: "Live" }]);
    expect(await screen.findByText("Gone")).toBeTruthy();
    expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["Live", "Gone"]);
  });

  it("formats the last-used date with the active dashboard locale", async () => {
    const lastUsedAt = "2026-09-23T12:00:00.000Z";
    setup([{ ...savedKey, lastUsedAt }]);
    const expected = new Intl.DateTimeFormat("fr", { dateStyle: "medium" }).format(new Date(lastUsedAt));
    expect(await screen.findByText(`widget.keys.lastUsed:${expected}`)).toBeTruthy();
  });

  it("turns live chat with the team on for a saved key", async () => {
    const { user, sent } = setup([{ ...savedKey, config: { liveChat: { enabled: false } } }]);
    await user.click(await screen.findByRole("button", { name: "widget:manage.edit" }));
    const toggle = screen.getByRole("switch", { name: /^widget\.fields\.liveChat/ });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await user.click(toggle);
    await user.click(screen.getByRole("button", { name: "widget.keys.save" }));
    await waitFor(() => expect(sent("PATCH")?.config.liveChat).toEqual({ enabled: true }));
  });

  it("keeps every saved origin separate when the operator adds another and saves", async () => {
    const { user, sent } = setup([{ ...savedKey, allowedOrigins: ["https://a.com", "https://b.com"] }]);
    await user.click(await screen.findByRole("button", { name: "widget:manage.edit" }));
    await user.type(screen.getByLabelText("widget.fields.origins"), ", https://c.com");
    await user.click(screen.getByRole("button", { name: "widget.keys.save" }));
    await waitFor(() => expect(sent("PATCH")?.allowedOrigins).toEqual(["https://a.com", "https://b.com", "https://c.com"]));
  });

  it("pauses a key from its menu and revokes it only after the operator confirms", async () => {
    const { user, sent } = setup([savedKey]);
    await user.click(await screen.findByRole("button", { name: "widget:manage.moreActions:Website" }));
    await user.click(await screen.findByRole("menuitem", { name: "widget.keys.pause" }));
    await waitFor(() => expect(sent("PATCH")).toEqual({ status: "disabled" }));

    await user.click(screen.getByRole("button", { name: "widget:manage.moreActions:Website" }));
    await user.click(await screen.findByRole("menuitem", { name: "widget.keys.revoke" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("widget:manage.revokeTitle:Website")).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "widget.keys.revoke" }));
    const fetchMock = vi.mocked(fetch);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH" && init.body === JSON.stringify({ status: "revoked" }))).toBe(true));
  });
});
